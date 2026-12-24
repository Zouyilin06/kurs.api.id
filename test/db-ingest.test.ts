import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { parseBcaHtmlString } from "../src/adapters/bca/parser";
import { computePayloadHash } from "../src/adapters/bca/validator";
import type { ScrapeFailure, ScrapeSuccess } from "../src/adapters/types";
import {
  getBankStatus,
  getCurrentRates,
  getRateHistory,
  recordFailedScrape,
  recordSuccessfulScrape,
} from "../src/db/rates-repo";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import fixtureHtmlRaw from "./fixtures/bca-en-kurs.html?raw";

const fixtureHtml = fixtureHtmlRaw as string;

async function buildScrapeSuccess(fetchedAt: string): Promise<ScrapeSuccess> {
  const parsed = parseBcaHtmlString(fixtureHtml);
  const payloadHash = await computePayloadHash(parsed.rates);
  return {
    ok: true,
    bankCode: "bca",
    sourceUpdatedAt: parsed.sourceUpdatedAt,
    fetchedAt,
    payloadHash,
    rates: parsed.rates,
    warnings: parsed.warnings,
  };
}

function buildScrapeFailure(message: string, fetchedAt: string): ScrapeFailure {
  return {
    ok: false,
    bankCode: "bca",
    reason: "blocked_403",
    httpStatus: 403,
    message,
    fetchedAt,
  };
}

describe("D1 rates repository", () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM rate_snapshots"),
      env.DB.prepare("DELETE FROM current_rates"),
      env.DB.prepare("DELETE FROM scrape_runs"),
      env.DB.prepare(
        `UPDATE banks
         SET health = 'unknown',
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
  });

  it("writes 18*3 rows on first ingest and deduplicates identical second ingest", async () => {
    const firstPayload = await buildScrapeSuccess("2026-12-24T07:30:00.000Z");
    const firstOutcome = await recordSuccessfulScrape(env.DB, firstPayload, "cf_cron");

    expect(firstOutcome.status).toBe("changed");
    expect(firstOutcome.writtenSnapshots).toBe(18 * 3);

    const currentRows = await getCurrentRates(env.DB, { bankCode: "bca" });
    expect(currentRows.length).toBe(18 * 3);

    const cnhHistoryAfterFirst = await getRateHistory(env.DB, {
      bankCode: "bca",
      currency: "CNH",
      rateType: "e_rate",
      sinceIso: "2020-01-01T00:00:00.000Z",
      limit: 100,
    });
    expect(cnhHistoryAfterFirst.length).toBe(1);

    const secondPayload = await buildScrapeSuccess("2026-12-24T07:40:00.000Z");
    const secondOutcome = await recordSuccessfulScrape(env.DB, secondPayload, "cf_cron");

    expect(secondOutcome.status).toBe("unchanged");
    expect(secondOutcome.writtenSnapshots).toBe(0);

    const snapshotCount = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM rate_snapshots").first<{
      cnt: number;
    }>();
    expect(snapshotCount?.cnt).toBe(18 * 3);

    const bank = await getBankStatus(env.DB, "bca");
    expect(bank?.health).toBe("healthy");
    expect(bank?.consecutive_failures).toBe(0);
    expect(bank?.last_payload_hash).toBe(firstPayload.payloadHash);
  });

  it("preserves current_rates and transitions health healthy -> degraded -> failing on 3 consecutive failures", async () => {
    const success = await buildScrapeSuccess("2026-12-24T07:30:00.000Z");
    await recordSuccessfulScrape(env.DB, success, "cf_cron");

    const f1 = await recordFailedScrape(
      env.DB,
      buildScrapeFailure("HTTP 403 attempt 1", "2026-12-24T07:40:00.000Z"),
      "cf_cron",
    );
    expect(f1).toEqual({ consecutiveFailures: 1, health: "degraded" });

    const f2 = await recordFailedScrape(
      env.DB,
      buildScrapeFailure("HTTP 403 attempt 2", "2026-12-24T07:50:00.000Z"),
      "cf_cron",
    );
    expect(f2).toEqual({ consecutiveFailures: 2, health: "degraded" });

    const f3 = await recordFailedScrape(
      env.DB,
      buildScrapeFailure("HTTP 403 attempt 3", "2026-12-24T08:00:00.000Z"),
      "cf_cron",
    );
    expect(f3).toEqual({ consecutiveFailures: 3, health: "failing" });

    const bank = await getBankStatus(env.DB, "bca");
    expect(bank?.health).toBe("failing");
    expect(bank?.consecutive_failures).toBe(3);
    expect(bank?.last_error).toContain("HTTP 403 attempt 3");

    const currentRows = await getCurrentRates(env.DB, {
      bankCode: "bca",
      currency: "CNH",
      rateType: "e_rate",
    });
    expect(currentRows.length).toBe(1);
    expect(currentRows[0]?.buy).toBe(2722.01);
    expect(currentRows[0]?.sell).toBe(2789.77);
  });
});
