/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { resetRateLimitStore } from "../src/api/rate-limit";
import worker from "../src/index";

const ADMIN_TOKEN = "test-ingest-secret-change-me";

async function appFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const req = new Request(`https://api.cekkurs.my.id${path}`, init);
  const res = await worker.fetch(req, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe("API keys & rate limiting", () => {
  beforeEach(async () => {
    resetRateLimitStore();
    await env.DB.prepare("DELETE FROM api_keys").run();
  });

  it("rejects unauthorized access to /internal/api-keys", async () => {
    const res = await appFetch("/internal/api-keys");
    expect(res.status).toBe(401);
  });

  it("creates SHA-256 hashed keys, enforces per-key rate limits, and disables deleted keys", async () => {
    // Create key with rate_limit_per_min = 2
    const createRes = await appFetch("/internal/api-keys", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        label: "test-client",
        tier: "developer",
        rate_limit_per_min: 2,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      data: { id: number; api_key: string; tier: string; rate_limit_per_min: number };
    };
    expect(created.ok).toBe(true);
    expect(created.data.api_key).toMatch(/^kk_live_[a-f0-9]{32}$/);

    // Stored hash must not equal plaintext
    const dbRow = await env.DB.prepare(
      "SELECT key_hash FROM api_keys WHERE id = ?",
    )
      .bind(created.data.id)
      .first<{ key_hash: string }>();
    expect(dbRow?.key_hash).not.toBe(created.data.api_key);
    expect(dbRow?.key_hash).toMatch(/^[a-f0-9]{64}$/);

    // GET /internal/api-keys must omit key_hash
    const listRes = await appFetch("/internal/api-keys", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: boolean;
      data: Array<Record<string, unknown>>;
    };
    expect(listBody.data.length).toBe(1);
    expect("key_hash" in listBody.data[0]!).toBe(false);

    // Invalid key returns 401
    const badRes = await appFetch("/v1/banks", {
      headers: { "X-API-Key": "kk_live_00000000000000000000000000000000" },
    });
    expect(badRes.status).toBe(401);

    // Valid key gets custom rate limit headers (1st & 2nd pass, 3rd returns 429)
    const r1 = await appFetch("/v1/banks", {
      headers: { "X-API-Key": created.data.api_key },
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-RateLimit-Limit")).toBe("2");
    expect(r1.headers.get("X-RateLimit-Remaining")).toBe("1");
    expect(r1.headers.get("X-RateLimit-Tier")).toBe("developer");

    const r2 = await appFetch("/v1/banks", {
      headers: { "X-API-Key": created.data.api_key },
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-RateLimit-Remaining")).toBe("0");

    const r3 = await appFetch("/v1/banks", {
      headers: { "X-API-Key": created.data.api_key },
    });
    expect(r3.status).toBe(429);
    expect(r3.headers.get("Retry-After")).toBeTruthy();
    const errBody = (await r3.json()) as { error: { code: string } };
    expect(errBody.error.code).toBe("rate_limit_exceeded");

    // Disable key via DELETE
    const delRes = await appFetch(`/internal/api-keys/${created.data.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(delRes.status).toBe(200);

    resetRateLimitStore();
    const afterRevoke = await appFetch("/v1/banks", {
      headers: { "X-API-Key": created.data.api_key },
    });
    expect(afterRevoke.status).toBe(401);
  });
});
