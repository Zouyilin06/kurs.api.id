import { Hono } from "hono";
import { z } from "zod";
import { sha256Hex, verifyAdminToken } from "../ingest/auth";

export interface ApiKeyRecord {
  id: number;
  label: string;
  tier: string;
  rate_limit_per_min: number;
  enabled: number;
  created_at: string;
  last_used_at: string | null;
}

const TOUCH_THROTTLE_MS = 5 * 60 * 1000;
const TOUCH_MAP_MAX = 5000;
const lastTouchByKeyId = new Map<number, number>();

export async function generateApiKey(): Promise<{
  plaintext: string;
  keyHash: string;
}> {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  const plaintext = `kk_live_${hex}`;
  const keyHash = await sha256Hex(plaintext);
  return { plaintext, keyHash };
}

export async function resolveApiKey(
  db: D1Database,
  rawKey: string,
): Promise<ApiKeyRecord | null> {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;

  const keyHash = await sha256Hex(trimmed);
  const row = await db
    .prepare(
      "SELECT id, label, tier, rate_limit_per_min, enabled, created_at, last_used_at FROM api_keys WHERE key_hash = ? AND enabled = 1 LIMIT 1",
    )
    .bind(keyHash)
    .first<ApiKeyRecord>();

  return row ?? null;
}

export async function touchApiKeyLastUsed(
  db: D1Database,
  keyId: number,
  nowMs = Date.now(),
): Promise<void> {
  const lastTouch = lastTouchByKeyId.get(keyId);
  if (lastTouch !== undefined && nowMs - lastTouch < TOUCH_THROTTLE_MS) {
    return;
  }

  lastTouchByKeyId.set(keyId, nowMs);
  if (lastTouchByKeyId.size > TOUCH_MAP_MAX) {
    while (lastTouchByKeyId.size > TOUCH_MAP_MAX) {
      const oldestKey = lastTouchByKeyId.keys().next().value;
      if (oldestKey === undefined) break;
      lastTouchByKeyId.delete(oldestKey);
    }
  }

  try {
    await db
      .prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
      .bind(new Date(nowMs).toISOString(), keyId)
      .run();
  } catch {
    // Best-effort telemetry: reads must never fail because of last_used_at.
  }
}

type AdminEnv = Env & {
  ADMIN_API_KEY?: string;
  INGEST_SECRET?: string;
};

const CreateApiKeySchema = z.object({
  label: z.string().trim().min(1).max(80),
  tier: z.enum(["free", "developer", "pro"]).optional().default("free"),
  rate_limit_per_min: z.number().int().min(1).max(10_000).optional(),
});

export function createApiKeysAdminRouter(): Hono<{ Bindings: AdminEnv }> {
  const router = new Hono<{ Bindings: AdminEnv }>();

  router.use("*", async (c, next) => {
    const authorized = await verifyAdminToken(
      c.req.header("Authorization"),
      c.env,
    );
    if (!authorized) {
      return c.json(
        {
          ok: false,
          error: {
            code: "unauthorized",
            message: "Invalid or missing bearer token",
          },
        },
        401,
      );
    }
    await next();
  });

  router.get("/", async (c) => {
    const result = await c.env.DB.prepare(
      "SELECT id, label, tier, rate_limit_per_min, enabled, created_at, last_used_at FROM api_keys ORDER BY id DESC",
    ).all<ApiKeyRecord>();

    return c.json({
      ok: true,
      data: result.results ?? [],
    });
  });

  router.post("/", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        {
          ok: false,
          error: {
            code: "invalid_payload",
            message: "Request body must be valid JSON",
          },
        },
        400,
      );
    }

    const parsed = CreateApiKeySchema.safeParse(body);
    if (!parsed.success) {
      const message =
        parsed.error.issues
          .map((issue) => {
            const path = issue.path.join(".");
            return path ? `${path}: ${issue.message}` : issue.message;
          })
          .join("; ") || "Invalid request payload";
      return c.json(
        {
          ok: false,
          error: { code: "invalid_payload", message },
        },
        400,
      );
    }

    const label = parsed.data.label;
    const tier = parsed.data.tier;
    const rateLimitPerMin =
      parsed.data.rate_limit_per_min ?? (tier === "pro" ? 300 : 120);
    const createdAt = new Date().toISOString();

    const { plaintext, keyHash } = await generateApiKey();
    const insertResult = await c.env.DB.prepare(
      "INSERT INTO api_keys (key_hash, label, tier, rate_limit_per_min, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)",
    )
      .bind(keyHash, label, tier, rateLimitPerMin, createdAt)
      .run();

    return c.json(
      {
        ok: true,
        data: {
          id: Number(insertResult.meta.last_row_id),
          api_key: plaintext,
          label,
          tier,
          rate_limit_per_min: rateLimitPerMin,
          created_at: createdAt,
          notice: "Store this API key safely; it will not be shown again.",
        },
      },
      201,
    );
  });

  router.delete("/:id", async (c) => {
    const rawId = c.req.param("id");
    if (!/^[1-9]\d*$/.test(rawId)) {
      return c.json(
        {
          ok: false,
          error: { code: "invalid_payload", message: "Invalid API key id" },
        },
        400,
      );
    }
    const id = Number(rawId);
    if (!Number.isSafeInteger(id)) {
      return c.json(
        {
          ok: false,
          error: { code: "invalid_payload", message: "Invalid API key id" },
        },
        400,
      );
    }

    const result = await c.env.DB.prepare(
      "UPDATE api_keys SET enabled = 0 WHERE id = ?",
    )
      .bind(id)
      .run();

    if ((result.meta.changes ?? 0) === 0) {
      return c.json(
        {
          ok: false,
          error: { code: "not_found", message: `API key ${id} not found` },
        },
        404,
      );
    }

    return c.json({
      ok: true,
      data: { id, enabled: false },
    });
  });

  return router;
}
