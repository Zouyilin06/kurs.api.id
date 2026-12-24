import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentRates } from "../src/db/rates-repo";
import {
  getNextPollIntervalMs,
  isWibMarketHours,
} from "../src/ingest/poller-do";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import fixtureHtmlRaw from "./fixtures/bca-en-kurs.html?raw";

const fixtureHtml = fixtureHtmlRaw as string;

describe("WIB market-hours polling helpers", () => {
  const cases: Array<{
    label: string;
    iso: string;
    marketHours: boolean;
    intervalMs: number;
  }> = [
    {
      label: "Mon 08:00 WIB",
      iso: "2026-12-28T01:00:00Z",
      marketHours: true,
      intervalMs: 10_000,
    },
    {
      label: "Fri 17:59 WIB",
      iso: "2026-12-25T10:59:00Z",
      marketHours: true,
      intervalMs: 10_000,
    },
    {
      label: "Fri 18:00 WIB",
      iso: "2026-12-25T11:00:00Z",
      marketHours: false,
      intervalMs: 300_000,
    },
    {
      label: "Mon 07:59 WIB",
      iso: "2026-12-28T00:59:00Z",
      marketHours: false,
      intervalMs: 300_000,
    },
    {
      label: "Sat 10:00 WIB",
      iso: "2026-12-26T03:00:00Z",
      marketHours: false,
      intervalMs: 300_000,
    },
    {
      label: "Sun 14:00 WIB",
      iso: "2026-12-27T07:00:00Z",
      marketHours: false,
      intervalMs: 300_000,
    },
  ];

  for (const c of cases) {
    it(`${c.label} -> marketHours=${c.marketHours}, interval=${c.intervalMs}`, () => {
      const nowMs = Date.parse(c.iso);
      expect(isWibMarketHours(nowMs)).toBe(c.marketHours);
      expect(getNextPollIntervalMs(nowMs)).toBe(c.intervalMs);
    });
  }
});

describe("BcaPollerDO continuous 10s alarm poller", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM scrape_runs"),
      env.DB.prepare("DELETE FROM rate_snapshots"),
      env.DB.prepare("DELETE FROM current_rates"),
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

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    const stub = env.BCA_POLLER.getByName("bca-test");
    await stub.stop();
  });

  it("schedules an alarm idempotently via ensureRunning and stops cleanly", async () => {
    const stub = env.BCA_POLLER.getByName("bca-test");
    const first = await stub.ensureRunning();
    expect(first.started).toBe(true);
    expect(first.nextAlarmAt).toBeGreaterThan(Date.now() - 5_000);

    const second = await stub.ensureRunning();
    expect(second.started).toBe(false);
    expect(second.nextAlarmAt).toBe(first.nextAlarmAt);

    const status = await stub.getStatus();
    expect(status.running).toBe(true);
    expect(status.activeIntervalMs).toBe(10_000);
    expect(status.offHoursIntervalMs).toBe(300_000);
    expect(typeof status.marketHours).toBe("boolean");
    expect(status.intervalMs).toBe(status.marketHours ? 10_000 : 300_000);

    await stub.stop();
    const stopped = await stub.getStatus();
    expect(stopped.running).toBe(false);
    expect(stopped.nextAlarmAt).toBeNull();
  });

  it("populates D1 on first alarm tick, diff-upserts only changed rows, and throttles snapshots", async () => {
    globalThis.fetch = vi.fn(async () => new Response(fixtureHtml, { status: 200 }));
    const stub = env.BCA_POLLER.getByName("bca-test");

    await stub.ensureRunning();
    const ranFirst = await runDurableObjectAlarm(stub);
    expect(ranFirst).toBe(true);

    const ratesAfterFirst = await getCurrentRates(env.DB, { bankCode: "bca" });
    expect(ratesAfterFirst.length).toBe(54);

    const snapCountFirst = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM rate_snapshots").first<{
      cnt: number;
    }>();
    expect(snapCountFirst?.cnt).toBe(54);

    // Second tick within 60s with ONLY CNH eRate-sell shifted slightly
    const shiftedHtml = fixtureHtml.replace("2,789.77", "2,791.00");
    globalThis.fetch = vi.fn(async () => new Response(shiftedHtml, { status: 200 }));

    const ranSecond = await runDurableObjectAlarm(stub);
    expect(ranSecond).toBe(true);

    const cnhERate = await getCurrentRates(env.DB, {
      bankCode: "bca",
      currency: "CNH",
      rateType: "e_rate",
    });
    expect(cnhERate[0]?.sell).toBe(2791);

    // Snapshots stay throttled within the 60s window
    const snapCountSecond = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM rate_snapshots").first<{
      cnt: number;
    }>();
    expect(snapCountSecond?.cnt).toBe(54);

    const status = await stub.getStatus();
    expect(status.running).toBe(true);
    expect(status.backoffMs).toBe(0);
    expect(status.lastStatus).toBe("changed");
  });

  it("backs off on HTTP 403 and snaps back to 10s on recovery", async () => {
    globalThis.fetch = vi.fn(async () => new Response("Forbidden", { status: 403 }));
    const stub = env.BCA_POLLER.getByName("bca-test");

    await stub.ensureRunning();
    await runDurableObjectAlarm(stub);

    const blockedStatus = await stub.getStatus();
    expect(blockedStatus.lastStatus).toBe("blocked_403");
    expect(blockedStatus.backoffMs).toBeGreaterThanOrEqual(30_000);
    expect(blockedStatus.running).toBe(true);

    // Recover with HTTP 200
    globalThis.fetch = vi.fn(async () => new Response(fixtureHtml, { status: 200 }));
    await runDurableObjectAlarm(stub);

    const recoveredStatus = await stub.getStatus();
    expect(recoveredStatus.backoffMs).toBe(0);
    expect(recoveredStatus.lastStatus).toBe("changed");
    expect(recoveredStatus.activeIntervalMs).toBe(10_000);
    expect(recoveredStatus.offHoursIntervalMs).toBe(300_000);
    expect(typeof recoveredStatus.marketHours).toBe("boolean");
    expect(recoveredStatus.intervalMs).toBe(
      recoveredStatus.marketHours ? 10_000 : 300_000,
    );
  });
});
