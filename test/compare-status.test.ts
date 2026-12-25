/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { parseBcaHtmlString } from "../src/adapters/bca/parser";
import { parseCimbHtmlString } from "../src/adapters/cimb/parser";
import { parseOcbcHtmlString } from "../src/adapters/ocbc/parser";
import { computePayloadHash } from "../src/adapters/validator";
import { resetRateLimitStore } from "../src/api/rate-limit";
import { recordSuccessfulScrape } from "../src/db/rates-repo";
import worker from "../src/index";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import bcaHtmlRaw from "./fixtures/bca-en-kurs.html?raw";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import cimbHtmlRaw from "./fixtures/cimb-kurs.html?raw";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import ocbcHtmlRaw from "./fixtures/ocbc-en-kurs.html?raw";

const bcaHtml = bcaHtmlRaw as string;
const cimbHtml = cimbHtmlRaw as string;
const ocbcHtml = ocbcHtmlRaw as string;

async function appFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const req = new Request(`https://api.cekkurs.my.id${path}`, init);
  const res = await worker.fetch(req, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe("Cross-bank comparison & status endpoints", () => {
  beforeEach(async () => {
    resetRateLimitStore();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM rate_snapshots"),
      env.DB.prepare("DELETE FROM current_rates"),
      env.DB.prepare("DELETE FROM scrape_runs"),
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
             last_error = NULL`,
      ),
    ]);

    const nowIso = new Date().toISOString();
    const bca = parseBcaHtmlString(bcaHtml);
    const cimb = parseCimbHtmlString(cimbHtml);
    const ocbc = parseOcbcHtmlString(ocbcHtml);

    await recordSuccessfulScrape(
      env.DB,
      {
        ok: true,
        bankCode: "bca",
        sourceUpdatedAt: bca.sourceUpdatedAt,
        fetchedAt: nowIso,
        payloadHash: await computePayloadHash(bca.rates),
        rates: bca.rates,
        warnings: bca.warnings,
      },
      "do_alarm",
    );
    await recordSuccessfulScrape(
      env.DB,
      {
        ok: true,
        bankCode: "cimb",
        sourceUpdatedAt: cimb.sourceUpdatedAt,
        fetchedAt: nowIso,
        payloadHash: await computePayloadHash(cimb.rates),
        rates: cimb.rates,
        warnings: cimb.warnings,
      },
      "do_alarm",
    );
    await recordSuccessfulScrape(
      env.DB,
      {
        ok: true,
        bankCode: "ocbc",
        sourceUpdatedAt: ocbc.sourceUpdatedAt,
        fetchedAt: nowIso,
        payloadHash: await computePayloadHash(ocbc.rates),
        rates: ocbc.rates,
        warnings: ocbc.warnings,
      },
      "do_alarm",
    );
  });

  it("GET /v1/compare/RMB compares all 3 active banks with ETag/304 support", async () => {
    const res = await appFetch("/v1/compare/RMB");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-RateLimit-Limit")).toBe("60");
    const etag = res.headers.get("ETag");
    expect(etag).toBeTruthy();

    const body = (await res.json()) as {
      ok: boolean;
      data: {
        banks_compared: number;
        best_sell: { bank_code: string; value: number };
        best_buy: { bank_code: string; value: number };
        sell_spread_across_banks: number;
        rates: Array<{ bank_code: string; currency: string; buy: number; sell: number }>;
      };
    };

    expect(body.ok).toBe(true);
    expect(body.data.banks_compared).toBe(3);
    expect(body.data.best_sell.bank_code).toBe("cimb");
    expect(body.data.best_sell.value).toBe(2752);
    expect(body.data.best_buy.bank_code).toBe("cimb");
    expect(body.data.best_buy.value).toBe(2737);
    expect(body.data.sell_spread_across_banks).toBeCloseTo(2803.44 - 2752, 4);

    const notMod = await appFetch("/v1/compare/RMB", {
      headers: { "If-None-Match": etag! },
    });
    expect(notMod.status).toBe(304);
  });

  it("GET /v1/compare/USD?type=e_rate filters to banks with e_rate only", async () => {
    const res = await appFetch("/v1/compare/USD?type=e_rate");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { banks_compared: number; rates: Array<{ bank_code: string }> };
    };
    expect(body.ok).toBe(true);
    expect(body.data.banks_compared).toBe(2);
    expect(body.data.rates.map((r) => r.bank_code).sort()).toEqual(["bca", "cimb"]);
  });

  it("GET /v1/compare/ZZZ returns 404", async () => {
    const res = await appFetch("/v1/compare/ZZZ");
    expect(res.status).toBe(404);
  });

  it("GET /status.json returns operational status, 3 banks with 24h stats, and recent runs", async () => {
    const res = await appFetch("/status.json");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      overall_status: string;
      banks: Array<{ code: string; uptime_24h_pct: number | null }>;
      recent_runs: Array<{ bank_code: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.overall_status).toBe("operational");
    expect(body.banks.length).toBe(3);
    expect(body.banks.every((b) => b.uptime_24h_pct === 100)).toBe(true);
    expect(body.recent_runs.length).toBeGreaterThanOrEqual(3);
  });

  it("GET /status returns HTML status page", async () => {
    const res = await appFetch("/status");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("cekkurs.my.id");
    expect(html).toContain("/status.json");
  });
});
