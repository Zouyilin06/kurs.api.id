import type { MiddlewareHandler } from "hono";
import { resolveApiKey, touchApiKeyLastUsed } from "./auth-keys";

export const ANONYMOUS_RATE_LIMIT_PER_MIN = 60;

const WINDOW_MS = 60_000;
const MAX_BUCKETS = 10_000;

interface RateLimitBucket {
  count: number;
  resetAtMs: number;
}

const buckets = new Map<string, RateLimitBucket>();

export interface RateLimitCheck {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtEpochSec: number;
  retryAfterSec: number;
}

export function checkRateLimit(
  bucketKey: string,
  limitPerMin: number,
  nowMs = Date.now(),
): RateLimitCheck {
  const limit = Math.max(1, Math.floor(limitPerMin));
  let bucket = buckets.get(bucketKey);

  if (!bucket || nowMs >= bucket.resetAtMs) {
    if (buckets.size >= MAX_BUCKETS && !buckets.has(bucketKey)) {
      for (const [key, entry] of buckets) {
        if (entry.resetAtMs <= nowMs) {
          buckets.delete(key);
        }
      }
      // Still at capacity with only live windows: drop the oldest insertion.
      while (buckets.size >= MAX_BUCKETS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey === undefined) break;
        buckets.delete(oldestKey);
      }
    }
    bucket = { count: 0, resetAtMs: nowMs + WINDOW_MS };
    buckets.set(bucketKey, bucket);
  }

  bucket.count += 1;

  const allowed = bucket.count <= limit;
  const remaining = Math.max(0, limit - bucket.count);
  const resetAtEpochSec = Math.ceil(bucket.resetAtMs / 1000);
  const retryAfterSec = allowed
    ? 0
    : Math.max(1, Math.ceil((bucket.resetAtMs - nowMs) / 1000));

  return {
    allowed,
    limit,
    remaining,
    resetAtEpochSec,
    retryAfterSec,
  };
}

export function resetRateLimitStore(): void {
  buckets.clear();
}

function applyRateLimitHeaders(
  res: Response,
  rateHeaders: Record<string, string>,
): Response {
  try {
    for (const [name, value] of Object.entries(rateHeaders)) {
      res.headers.set(name, value);
    }
    return res;
  } catch {
    const headers = new Headers(res.headers);
    for (const [name, value] of Object.entries(rateHeaders)) {
      headers.set(name, value);
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
}

export const apiKeyAndRateLimitMiddleware: MiddlewareHandler<{
  Bindings: Env;
}> = async (c, next) => {
  if (c.req.method === "OPTIONS") {
    return next();
  }

  const rawApiKey = c.req.header("X-API-Key")?.trim();

  let bucketKey: string;
  let limit: number;
  let tier: string;

  if (rawApiKey) {
    const record = await resolveApiKey(c.env.DB, rawApiKey);
    if (!record) {
      return c.json(
        {
          ok: false,
          error: {
            code: "invalid_api_key",
            message: "Invalid or disabled API key.",
          },
        },
        401,
      );
    }

    try {
      const touchPromise = touchApiKeyLastUsed(c.env.DB, record.id).catch(
        () => {},
      );
      c.executionCtx.waitUntil(touchPromise);
    } catch {
      // executionCtx may be unavailable in minimal test environments.
      void touchApiKeyLastUsed(c.env.DB, record.id);
    }

    bucketKey = `key:${record.id}`;
    limit = record.rate_limit_per_min;
    tier = record.tier;
  } else {
    const clientIp =
      c.req.header("CF-Connecting-IP")?.trim() ||
      c.req.header("X-Forwarded-For")?.split(",")[0]?.trim() ||
      "anonymous";
    bucketKey = `ip:${clientIp}`;
    limit = ANONYMOUS_RATE_LIMIT_PER_MIN;
    tier = "anonymous";
  }

  const check = checkRateLimit(bucketKey, limit);
  const rateHeaders: Record<string, string> = {
    "X-RateLimit-Limit": String(check.limit),
    "X-RateLimit-Remaining": String(check.remaining),
    "X-RateLimit-Reset": String(check.resetAtEpochSec),
    "X-RateLimit-Tier": tier,
  };

  if (!check.allowed) {
    return c.json(
      {
        ok: false,
        error: {
          code: "rate_limit_exceeded",
          message: `Rate limit exceeded (${check.limit} requests per minute). Retry after ${check.retryAfterSec}s.`,
        },
      },
      429,
      { ...rateHeaders, "Retry-After": String(check.retryAfterSec) },
    );
  }

  await next();
  c.res = applyRateLimitHeaders(c.res, rateHeaders);
};
