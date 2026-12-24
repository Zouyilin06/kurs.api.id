export interface EdgeCacheOptions {
  maxAgeSeconds?: number;
  swrSeconds?: number;
  etag?: string;
}

function getDefaultCache(): Cache | null {
  try {
    if (typeof caches !== "undefined" && caches && "default" in caches) {
      return caches.default;
    }
  } catch {
    // Cache API unavailable in some test/non-Workers environments.
  }
  return null;
}

function normalizeEtag(etag: string): string {
  const trimmed = etag.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('W/"') && trimmed.endsWith('"'))
  ) {
    return trimmed;
  }
  return `"${trimmed.replace(/"/g, "")}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string | null): boolean {
  if (!ifNoneMatch || !etag) return false;
  const trimmedHeader = ifNoneMatch.trim();
  if (trimmedHeader === "*") return true;

  const stripWeak = (value: string): string =>
    value.trim().replace(/^W\//i, "");
  const target = stripWeak(etag);

  return trimmedHeader
    .split(",")
    .map((candidate) => stripWeak(candidate))
    .some((candidate) => candidate === target);
}

function buildNotModifiedResponse(
  sourceHeaders: Headers,
  cacheControl: string,
  etag: string | null,
): Response {
  const headers = new Headers();
  headers.set("Cache-Control", cacheControl);
  if (etag) headers.set("ETag", etag);

  for (const name of [
    "Access-Control-Allow-Origin",
    "Access-Control-Allow-Methods",
    "X-Content-Type-Options",
    "Vary",
  ]) {
    const val = sourceHeaders.get(name);
    if (val) headers.set(name, val);
  }

  return new Response(null, { status: 304, headers });
}

function buildCacheKeyRequest(request: Request, cacheKeySuffix: string): Request {
  const url = new URL(request.url);
  if (cacheKeySuffix) {
    const sep = url.search ? "&" : "?";
    url.search = `${url.search}${sep}__ck=${encodeURIComponent(cacheKeySuffix)}`;
  }
  return new Request(url.toString(), { method: "GET" });
}

/**
 * Wraps a GET response builder with Cloudflare Workers edge caching (caches.default),
 * Cache-Control stale-while-revalidate headers, and ETag / If-None-Match 304 handling.
 */
export async function withEdgeCache(
  request: Request,
  cacheKeySuffix: string,
  buildResponse: () => Promise<Response>,
  opts?: EdgeCacheOptions,
): Promise<Response> {
  const maxAge = Math.max(0, Math.floor(opts?.maxAgeSeconds ?? 60));
  const swr = Math.max(0, Math.floor(opts?.swrSeconds ?? 300));
  const cacheControl = `public, max-age=${maxAge}, stale-while-revalidate=${swr}`;
  const requestedEtag = opts?.etag ? normalizeEtag(opts.etag) : null;
  const ifNoneMatch = request.headers.get("If-None-Match");

  const isCacheableMethod = request.method.toUpperCase() === "GET";
  if (isCacheableMethod && requestedEtag && etagMatches(ifNoneMatch, requestedEtag)) {
    const baseHeaders = new Headers({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "X-Content-Type-Options": "nosniff",
    });
    return buildNotModifiedResponse(baseHeaders, cacheControl, requestedEtag);
  }

  const cache = isCacheableMethod ? getDefaultCache() : null;
  const cacheKey = cache ? buildCacheKeyRequest(request, cacheKeySuffix) : null;

  if (cache && cacheKey) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const cachedEtag = cached.headers.get("ETag") ?? requestedEtag;
        if (etagMatches(ifNoneMatch, cachedEtag)) {
          return buildNotModifiedResponse(
            cached.headers,
            cached.headers.get("Cache-Control") ?? cacheControl,
            cachedEtag,
          );
        }
        return cached;
      }
    } catch {
      // Fall through to rebuilding the response.
    }
  }

  const built = await buildResponse();
  const headers = new Headers(built.headers);
  const finalEtag = requestedEtag ?? headers.get("ETag");

  if (built.status === 200) {
    headers.set("Cache-Control", cacheControl);
    if (finalEtag) {
      headers.set("ETag", finalEtag);
    }
  }

  if (isCacheableMethod && built.status === 200 && etagMatches(ifNoneMatch, finalEtag)) {
    return buildNotModifiedResponse(headers, cacheControl, finalEtag);
  }

  const response = new Response(built.body, {
    status: built.status,
    statusText: built.statusText,
    headers,
  });

  if (cache && cacheKey && built.status === 200) {
    try {
      await cache.put(cacheKey, response.clone());
    } catch {
      // Ignore cache write errors so responses are always served.
    }
  }

  return response;
}
