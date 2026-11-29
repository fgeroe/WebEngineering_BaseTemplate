import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * HTTP caching per route (Playground 7, Task 1). A route opts in with
 * `config: { cache: 'public' }`; everything else is `no-store`.
 *
 * - public:   the same answer for everyone. Browsers and shared caches (CDN,
 *             proxy) may reuse it for 60 s without asking, then serve it stale
 *             for up to 5 more minutes while they revalidate in the background.
 * - private:  depends on who asks (the session cookie decides `canDelete`).
 *             Only the browser may keep it, and only if it asks the server
 *             before every use (`no-cache`); the ETag makes that a cheap 304.
 * - no-store: personal data, errors and writes. Nobody keeps a copy.
 */
export type CachePolicy = 'public' | 'private' | 'no-store';

declare module 'fastify' {
  interface FastifyContextConfig {
    cache?: CachePolicy;
  }
}

export const publicMaxAgeSeconds = 60;
export const staleWhileRevalidateSeconds = 300;

export const cacheControl: Record<CachePolicy, string> = {
  public: `public, max-age=${publicMaxAgeSeconds}, stale-while-revalidate=${staleWhileRevalidateSeconds}`,
  private: 'private, no-cache',
  'no-store': 'private, no-store',
};

/** A strong ETag: the SHA-256 of the exact response body. */
function entityTag(body: string | Buffer): string {
  return `"${createHash('sha256').update(body).digest('base64url')}"`;
}

/**
 * If-None-Match may list several tags or `*` and uses the weak comparison,
 * so `W/"abc"` matches `"abc"` (RFC 9110, sections 8.8.3.2 and 13.1.2).
 */
function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === '*') return true;
  return header
    .split(',')
    .some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

export function setupHttpCache(app: FastifyInstance): void {
  // onSend runs after serialisation, so the payload is the final JSON string
  app.addHook('onSend', async (request, reply, payload) => {
    const policy = request.routeOptions.config.cache;
    const cacheable =
      (request.method === 'GET' || request.method === 'HEAD') &&
      reply.statusCode === 200 &&
      (policy === 'public' || policy === 'private');

    if (!cacheable) {
      // errors of cacheable routes and every route without a policy; a header
      // set by a plugin itself (the static files of /api/docs) stays
      if (policy !== undefined || !reply.hasHeader('cache-control')) {
        void reply.header('cache-control', cacheControl['no-store']);
      }
      return payload;
    }

    void reply.header('cache-control', cacheControl[policy]);
    if (policy === 'private') {
      // the answer differs per session cookie; keep CORS' "Vary: Origin"
      const vary = reply.getHeader('vary');
      void reply.header(
        'vary',
        vary === undefined ? 'Cookie' : `${String(vary)}, Cookie`
      );
    }

    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) {
      return payload; // streams get no ETag
    }
    const etag = entityTag(payload);
    void reply.header('etag', etag);

    if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
      // the client's copy is still current: status and headers, no body
      void reply.code(304);
      void reply.removeHeader('content-type');
      return null;
    }
    return payload;
  });
}
