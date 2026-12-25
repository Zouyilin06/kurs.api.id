/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateRateAlerts, notifyScraperHealthAlert } from "../src/alerts/evaluator";
import worker from "../src/index";

const ADMIN_TOKEN = "test-ingest-secret-change-me";

async function appFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const req = new Request(`https://api.cekkurs.my.id${path}`, init);
  const res = await worker.fetch(req, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe("Server-side alerts engine & CRUD routes", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM alert_events"),
      env.DB.prepare("DELETE FROM alert_rules"),
      env.DB.prepare("DELETE FROM health_alert_events"),
    ]);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("rejects unauthorized access to /internal/alerts", async () => {
    const res = await appFetch("/internal/alerts");
    expect(res.status).toBe(401);
  });

  it("supports CRUD lifecycle on /internal/alerts", async () => {
    const createRes = await appFetch("/internal/alerts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        bank_code: "bca",
        currency: "RMB",
        rate_type: "e_rate",
        metric: "sell",
        operator: "lte",
        threshold: 2780,
        offset_idr: -9,
        channel: "telegram",
        destination: "default",
        cooldown_minutes: 30,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      data: { id: number; currency: string; threshold: number };
    };
    expect(created.data.currency).toBe("CNH");

    const listRes = await appFetch("/internal/alerts?include_events=true", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: boolean;
      data: Array<{ id: number }>;
      events: unknown[];
    };
    expect(listBody.data.length).toBe(1);
    expect(Array.isArray(listBody.events)).toBe(true);

    const patchRes = await appFetch(`/internal/alerts/${created.data.id}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ threshold: 2775, enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { data: { threshold: number; enabled: number } };
    expect(patched.data.threshold).toBe(2775);
    expect(patched.data.enabled).toBe(0);

    const delRes = await appFetch(`/internal/alerts/${created.data.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(delRes.status).toBe(200);
  });

  it("evaluates offset_idr rules, dispatches Telegram notification, and enforces cooldown", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    globalThis.fetch = fetchSpy as typeof fetch;

    await env.DB.prepare(
      `INSERT INTO alert_rules
         (bank_code, currency, rate_type, metric, operator, threshold, offset_idr, channel, destination, cooldown_minutes, enabled, created_at)
       VALUES ('bca', 'CNH', 'e_rate', 'sell', 'lte', 2781, -9, 'telegram', 'default', 60, 1, ?)`,
    )
      .bind("2026-12-25T00:00:00.000Z")
      .run();

    const alertEnv = {
      ...env,
      TELEGRAM_BOT_TOKEN: "123456:fake-token",
      TELEGRAM_CHAT_ID: "-100123456",
    };

    const rates = [{ currency: "CNH", rateType: "e_rate" as const, buy: 2722, sell: 2789.77 }];

    const first = await evaluateRateAlerts(alertEnv, "bca", rates, "2026-12-25T06:00:00.000Z");
    expect(first).toEqual({ evaluated: 1, triggered: 1, sent: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const events = await env.DB.prepare("SELECT status, observed_value FROM alert_events").all<{
      status: string;
      observed_value: number;
    }>();
    expect(events.results.length).toBe(1);
    expect(events.results[0]?.status).toBe("sent");
    expect(events.results[0]?.observed_value).toBeCloseTo(2780.77, 2);

    // Within 60m cooldown -> suppressed
    const second = await evaluateRateAlerts(alertEnv, "bca", rates, "2026-12-25T06:15:00.000Z");
    expect(second).toEqual({ evaluated: 1, triggered: 0, sent: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends health alert strictly on consecutiveFailures === 3", async () => {
    const fetchSpy = vi.fn(async () => new Response("", { status: 204 }));
    globalThis.fetch = fetchSpy as typeof fetch;

    const alertEnv = {
      ...env,
      DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/12345/abcdef",
    };

    await notifyScraperHealthAlert(alertEnv, "bca", 1, "timeout");
    await notifyScraperHealthAlert(alertEnv, "bca", 2, "timeout");
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    await notifyScraperHealthAlert(alertEnv, "bca", 3, "HTTP 403");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await notifyScraperHealthAlert(alertEnv, "bca", 4, "HTTP 403");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const rows = await env.DB.prepare(
      "SELECT bank_code, consecutive_failures, channel, status FROM health_alert_events",
    ).all<{ bank_code: string; consecutive_failures: number; channel: string; status: string }>();
    expect(rows.results.length).toBe(1);
    expect(rows.results[0]).toEqual({
      bank_code: "bca",
      consecutive_failures: 3,
      channel: "discord",
      status: "sent",
    });
  });
});
