/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { parseBcaHtmlString } from "../src/adapters/bca/parser";
import { computePayloadHash } from "../src/adapters/bca/validator";
import { resetRateLimitStore } from "../src/api/rate-limit";
import { recordSuccessfulScrape } from "../src/db/rates-repo";
import worker from "../src/index";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import fixtureHtmlRaw from "./fixtures/bca-en-kurs.html?raw";

const fixtureHtml = fixtureHtmlRaw as string;

async function appFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const req = new Request(`https://kurs-api-id.wilsondharmazou.workers.dev${path}`, init);
  const res = await worker.fetch(req, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe("API routes", () => {
  beforeEach(async () => {
    resetRateLimitStore();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM rate_snapshots"),
      env.DB.prepare("DELETE FROM current_rates"),
      env.DB.prepare("DELETE FROM scrape_runs"),
      env.DB.prepare("UPDATE banks SET enabled = 0 WHERE code != 'bca'"),
      env.DB.prepare(
        `UPDATE banks
         SET enabled = 1,
             health = 'unknown',
             last_checked_at = NULL,
             last_ok_at = NULL,
             last_changed_at = NULL,
             last_payload_hash = NULL,
             last_source_updated_at = NULL,
             consecutive_failures = 0,
             last_error = NULL
         WHERE code = 'bca'`,
      ),
    ]);

    const parsed = parseBcaHtmlString(fixtureHtml);
    const payloadHash = await computePayloadHash(parsed.rates);
    await recordSuccessfulScrape(
      env.DB,
      {
        ok: true,
        bankCode: "bca",
        sourceUpdatedAt: parsed.sourceUpdatedAt,
        fetchedAt: new Date().toISOString(),
        payloadHash,
        rates: parsed.rates,
        warnings: parsed.warnings,
      },
      "cf_cron",
    );
  });

  it("GET /health returns ok status and bca bank health", async () => {
    const res = await appFetch("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      status: string;
      db: string;
      banks: { bca: { health: string; consecutive_failures: number } };
    };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("ok");
    expect(body.db).toBe("ok");
    expect(body.banks.bca.health).toBe("healthy");
    expect(body.banks.bca.consecutive_failures).toBe(0);
  });

  it("GET /v1/banks lists bca with 18 currencies", async () => {
    const res = await appFetch("/v1/banks");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: Array<{ code: string; currencies: string[]; health: string }>;
    };
    expect(body.ok).toBe(true);
    const bca = body.data.find((b) => b.code === "bca");
    expect(bca).toBeDefined();
    expect(bca?.currencies.length).toBe(18);
    expect(bca?.currencies).toContain("CNH");
  });

  it("GET /v1/rates returns normalized rows with ETag and supports 304 Not Modified", async () => {
    const first = await appFetch("/v1/rates?bank=bca&type=e_rate");
    expect(first.status).toBe(200);
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const body = (await first.json()) as {
      ok: boolean;
      data: Array<{ currency: string; rate_type: string }>;
      meta: { indicative: boolean; unofficial: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.data.length).toBe(18);
    expect(body.meta.indicative).toBe(true);
    expect(body.meta.unofficial).toBe(true);

    const conditional = await appFetch("/v1/rates?bank=bca&type=e_rate", {
      headers: { "If-None-Match": etag! },
    });
    expect(conditional.status).toBe(304);
  });

  it("GET /v1/rates/bca/RMB?offset_idr=-9 resolves RMB alias to CNH with estimated offset", async () => {
    const res = await appFetch("/v1/rates/bca/RMB?offset_idr=-9");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: {
        bank: string;
        currency: string;
        requested_currency: string;
        rates: {
          e_rate: { buy: number; sell: number; spread: number };
          bank_notes: { buy: number | null; sell: number | null; spread: number | null };
        };
        estimated_with_offset: {
          offset_idr: number;
          e_rate_sell: number;
          e_rate_buy: number;
        };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.currency).toBe("CNH");
    expect(body.data.requested_currency).toBe("RMB");
    expect(body.data.rates.e_rate.buy).toBe(2722.01);
    expect(body.data.rates.e_rate.sell).toBe(2789.77);
    expect(body.data.rates.bank_notes.buy).toBeNull();
    expect(body.data.rates.bank_notes.sell).toBeNull();
    expect(body.data.estimated_with_offset.offset_idr).toBe(-9);
    expect(body.data.estimated_with_offset.e_rate_sell).toBeCloseTo(2780.77, 4);
    expect(body.data.estimated_with_offset.e_rate_buy).toBeCloseTo(2713.01, 4);
  });

  it("GET /v1/rates/bca/CNH/history returns chronological snapshot points", async () => {
    const res = await appFetch("/v1/rates/bca/CNH/history?type=e_rate&range=7d");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: {
        bank: string;
        currency: string;
        rate_type: string;
        points: Array<{ buy: number; sell: number; recorded_at: string }>;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.currency).toBe("CNH");
    expect(body.data.rate_type).toBe("e_rate");
    expect(body.data.points.length).toBeGreaterThanOrEqual(1);
    expect(body.data.points[0]?.sell).toBe(2789.77);
  });

  it("GET /v1/convert converts IDR -> CNH with offset applied", async () => {
    const res = await appFetch(
      "/v1/convert?bank=bca&from=IDR&to=CNH&amount=10000000&type=e_rate&offset_idr=-9",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: {
        from: string;
        to: string;
        rate_used: number;
        offset_idr: number;
        result: number;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.from).toBe("IDR");
    expect(body.data.to).toBe("CNH");
    expect(body.data.offset_idr).toBe(-9);
    expect(body.data.rate_used).toBeCloseTo(2780.77, 4);
    expect(body.data.result).toBeCloseTo(10000000 / 2780.77, 2);
  });

  it("GET /openapi.json returns OpenAPI 3.1.0 specification", async () => {
    const res = await appFetch("/openapi.json");
    expect(res.status).toBe(200);
    const spec = (await res.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/v1/rates"]).toBeDefined();
    expect(spec.paths["/v1/convert"]).toBeDefined();
  });

  it("POST /internal/ingest rejects missing and wrong Bearer tokens with 401", async () => {
    const missing = await appFetch("/internal/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bankCode: "bca", rates: [] }),
    });
    expect(missing.status).toBe(401);

    const wrong = await appFetch("/internal/ingest", {
      method: "POST",
      headers: {
        Authorization: "Bearer totally-wrong-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ bankCode: "bca", rates: [] }),
    });
    expect(wrong.status).toBe(401);
  });
});
