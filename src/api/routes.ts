import { Hono } from "hono";
import type { RateType } from "../adapters/types";
import {
  type BankRow,
  type CurrentRateRow,
  getBank24hStats,
  getBankStatus,
  getCurrentRates,
  getRateHistory,
  getRecentScrapeRuns,
  listBankCurrencies,
  listBanks,
} from "../db/rates-repo";
import { openApiSpec } from "../docs/openapi";
import { listAdapters } from "../adapters/registry";
import { isWibMarketHours, type PollerStatus } from "../ingest/poller-do";
import { resolveCurrencyAlias } from "./aliases";
import { withEdgeCache } from "./cache";
import { apiKeyAndRateLimitMiddleware } from "./rate-limit";

const DISCLAIMER =
  "Indicative snapshot from public bank rate pages; unofficial and not affiliated with BCA, CIMB Niaga, OCBC, or any listed bank.";

const VALID_RATE_TYPES = new Set<RateType>([
  "e_rate",
  "tt_counter",
  "bank_notes",
]);

const COMPARE_TIER_ORDER: ReadonlyArray<RateType> = [
  "e_rate",
  "tt_counter",
  "bank_notes",
];

const RANGE_MS: Record<string, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
};

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function computeSpread(buy: number | null, sell: number | null): number | null {
  if (buy === null || sell === null) return null;
  return round4(sell - buy);
}

function buildMeta(
  sourceUpdatedAt: string | null,
  fetchedAt: string | null,
  stale: boolean,
) {
  return {
    source_updated_at: sourceUpdatedAt,
    fetched_at: fetchedAt,
    stale,
    indicative: true,
    unofficial: true,
    disclaimer: DISCLAIMER,
  };
}

function okResponse<T>(
  data: T,
  meta: ReturnType<typeof buildMeta>,
  headers?: HeadersInit,
): Response {
  return Response.json(
    { ok: true, data, meta },
    { status: 200, headers },
  );
}

function errorResponse(
  status: 400 | 404 | 500,
  code: string,
  message: string,
): Response {
  return Response.json(
    { ok: false, error: { code, message } },
    { status },
  );
}

function isValidRateType(value: string): value is RateType {
  return VALID_RATE_TYPES.has(value as RateType);
}

function parseOffsetParam(
  raw: string | undefined,
  requiredWhenPresent = false,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw.trim() === "") {
    if (requiredWhenPresent) {
      return { ok: false, message: "offset_idr must be a finite number between -500 and 500." };
    }
    return { ok: true, value: undefined };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < -500 || num > 500) {
    return {
      ok: false,
      message: "offset_idr must be a finite number between -500 and 500.",
    };
  }
  return { ok: true, value: num };
}

function buildBankEtag(bank: BankRow | null, suffix: string): string | undefined {
  if (!bank?.last_payload_hash) return undefined;
  return `${bank.last_payload_hash}-${suffix}`;
}

function computeAgeSeconds(lastOkAt: string | null, nowMs = Date.now()): number | null {
  if (!lastOkAt) return null;
  const parsed = Date.parse(lastOkAt);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, Math.floor((nowMs - parsed) / 1000));
}

/**
 * Determines whether a bank's latest FX snapshot should be considered stale.
 * During WIB business hours (Mon-Fri 08:00-18:00 UTC+7), > 2h is stale; otherwise > 24h.
 */
export function computeIsStale(bank: BankRow | null, nowMs = Date.now()): boolean {
  if (bank === null) return true;
  if (!bank.last_ok_at) return true;
  if (bank.health !== "healthy") return true;

  const lastOkMs = Date.parse(bank.last_ok_at);
  if (Number.isNaN(lastOkMs)) return true;

  const ageMs = nowMs - lastOkMs;
  const wibDate = new Date(nowMs + 7 * 60 * 60 * 1000);
  const day = wibDate.getUTCDay(); // 0 = Sun, 1..5 = Mon..Fri, 6 = Sat
  const hour = wibDate.getUTCHours();
  const isWibBusinessHours = day >= 1 && day <= 5 && hour >= 8 && hour < 18;

  const maxAgeMs = isWibBusinessHours
    ? 2 * 60 * 60 * 1000
    : 24 * 60 * 60 * 1000;

  return ageMs > maxAgeMs;
}

function latestTimestamp(
  rows: CurrentRateRow[],
  field: "source_updated_at" | "fetched_at",
): string | null {
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const row of rows) {
    const val = row[field];
    if (!val) continue;
    const ms = Date.parse(val);
    if (!Number.isNaN(ms) && ms > latestMs) {
      latestMs = ms;
      latest = val;
    }
  }
  return latest;
}

function renderDocsHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>cekkurs.my.id — API Docs</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #0b1020;
      color: #e5e7eb;
      line-height: 1.5;
    }
    .wrap { max-width: 960px; margin: 0 auto; padding: 2rem 1.25rem 4rem; }
    h1 { margin: 0 0 0.25rem; font-size: 1.75rem; }
    .sub { color: #9ca3af; margin: 0 0 1.5rem; font-size: 0.95rem; }
    .top-links { display: flex; gap: 0.75rem; flex-wrap: wrap; margin-bottom: 1.5rem; }
    .top-links a {
      color: #60a5fa; text-decoration: none; font-size: 0.9rem;
      border: 1px solid #26314f; border-radius: 6px; padding: 0.35rem 0.75rem;
      background: #111933;
    }
    .card {
      background: #111933; border: 1px solid #26314f; border-radius: 10px;
      padding: 1rem 1.2rem; margin-bottom: 1rem;
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; }
    .method {
      display: inline-block; font-size: 0.75rem; font-weight: 700;
      padding: 0.15rem 0.5rem; border-radius: 4px; background: #064e3b; color: #6ee7b7;
      margin-right: 0.5rem;
    }
    .path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.95rem; }
    .summary { color: #9ca3af; font-size: 0.9rem; margin: 0.4rem 0 0; }
    button {
      background: #2563eb; color: #fff; border: 0; border-radius: 6px;
      padding: 0.35rem 0.8rem; font-size: 0.85rem; cursor: pointer;
    }
    button:hover { background: #1d4ed8; }
    .params { margin-top: 0.6rem; font-size: 0.85rem; color: #cbd5e1; }
    .params code { color: #93c5fd; }
    pre {
      margin: 0.75rem 0 0; padding: 0.75rem; border-radius: 8px;
      background: #070b16; border: 1px solid #1e293b; overflow-x: auto;
      font-size: 0.8rem; max-height: 320px; display: none;
    }
    .notice {
      margin-top: 2rem; font-size: 0.8rem; color: #94a3b8;
      border-top: 1px solid #1e293b; padding-top: 1rem;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>cekkurs.my.id API</h1>
    <p class="sub">Unofficial, indicative Indonesian multi-bank FX rate API (BCA, CIMB Niaga, OCBC Indonesia).</p>
    <div class="top-links">
      <a href="/">← Dashboard</a>
      <a href="/status">Status</a>
      <a href="/openapi.json">openapi.json</a>
      <a href="/health">/health</a>
    </div>
    <div id="endpoints">Loading OpenAPI spec…</div>
    <p class="notice">${DISCLAIMER}</p>
  </div>
  <script>
    const SAMPLES = {
      "/health": "/health",
      "/status.json": "/status.json",
      "/v1/banks": "/v1/banks",
      "/v1/rates": "/v1/rates?bank=bca&currency=CNH",
      "/v1/rates/{bank}/{currency}": "/v1/rates/bca/CNH?offset_idr=-9",
      "/v1/rates/{bank}/{currency}/history": "/v1/rates/bca/CNH/history?type=e_rate&range=24h",
      "/v1/compare/{currency}": "/v1/compare/RMB",
      "/v1/convert": "/v1/convert?bank=bca&from=IDR&to=CNH&amount=10000000&type=e_rate&offset_idr=-9"
    };
    const root = document.getElementById("endpoints");
    fetch("/openapi.json")
      .then((r) => r.json())
      .then((spec) => {
        root.textContent = "";
        Object.entries(spec.paths || {}).forEach(([path, methods]) => {
          Object.entries(methods).forEach(([method, op]) => {
            const card = document.createElement("div");
            card.className = "card";

            const row = document.createElement("div");
            row.className = "row";

            const left = document.createElement("div");
            const badge = document.createElement("span");
            badge.className = "method";
            badge.textContent = method.toUpperCase();
            const pathEl = document.createElement("span");
            pathEl.className = "path";
            pathEl.textContent = path;
            left.appendChild(badge);
            left.appendChild(pathEl);

            const sampleUrl = SAMPLES[path] || path;
            const btn = document.createElement("button");
            btn.textContent = "Try it";

            const pre = document.createElement("pre");
            btn.addEventListener("click", async () => {
              pre.style.display = "block";
              pre.textContent = "GET " + sampleUrl + " …";
              try {
                const res = await fetch(sampleUrl);
                const json = await res.json();
                pre.textContent = "HTTP " + res.status + "\\n" + JSON.stringify(json, null, 2);
              } catch (err) {
                pre.textContent = "Error: " + String(err);
              }
            });

            row.appendChild(left);
            row.appendChild(btn);
            card.appendChild(row);

            const summary = document.createElement("p");
            summary.className = "summary";
            summary.textContent = op.summary || op.description || "";
            card.appendChild(summary);

            if (Array.isArray(op.parameters) && op.parameters.length > 0) {
              const pDiv = document.createElement("div");
              pDiv.className = "params";
              const label = document.createElement("strong");
              label.textContent = "Params: ";
              pDiv.appendChild(label);
              op.parameters.forEach((p, idx) => {
                const code = document.createElement("code");
                code.textContent = p.name + (p.required ? "*" : "");
                pDiv.appendChild(code);
                if (idx < op.parameters.length - 1) {
                  pDiv.appendChild(document.createTextNode(", "));
                }
              });
              card.appendChild(pDiv);
            }

            card.appendChild(pre);
            root.appendChild(card);
          });
        });
      })
      .catch((err) => {
        root.textContent = "Failed to load /openapi.json: " + String(err);
      });
  </script>
</body>
</html>`;
}

function renderStatusHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>cekkurs.my.id — Service Status</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #0a0e16;
      color: #eef3f9;
      line-height: 1.5;
    }
    .wrap { max-width: 1020px; margin: 0 auto; padding: 2rem 1.25rem 4rem; }
    .top { display: flex; justify-content: space-between; align-items: center; gap: 1rem; flex-wrap: wrap; margin-bottom: 1.5rem; }
    h1 { margin: 0; font-size: 1.65rem; }
    .sub { color: #7f91ac; margin: 0.25rem 0 0; font-size: 0.92rem; }
    .links { display: flex; gap: 0.6rem; flex-wrap: wrap; }
    .links a {
      color: #38bdf8; text-decoration: none; font-size: 0.85rem;
      border: 1px solid #243149; border-radius: 8px; padding: 0.4rem 0.75rem; background: #121926;
    }
    .banner {
      display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap;
      padding: 1rem 1.2rem; border-radius: 12px; border: 1px solid #243149; background: #121926; margin-bottom: 1.25rem;
    }
    .pill {
      display: inline-flex; align-items: center; gap: 0.45rem;
      padding: 0.3rem 0.8rem; border-radius: 999px; font-size: 0.85rem; font-weight: 700; text-transform: uppercase;
      letter-spacing: 0.04em; background: #182233; color: #b6c4d8; border: 1px solid #243149;
    }
    .pill.ok { background: rgba(16,185,129,0.14); color: #10b981; border-color: rgba(16,185,129,0.4); }
    .pill.warn { background: rgba(245,158,11,0.14); color: #f59e0b; border-color: rgba(245,158,11,0.4); }
    .pill.err { background: rgba(244,63,94,0.14); color: #f43f5e; border-color: rgba(244,63,94,0.4); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }
    .card {
      background: #121926; border: 1px solid #243149; border-radius: 12px; padding: 1rem 1.15rem;
    }
    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; margin-bottom: 0.65rem; }
    .bank-name { font-weight: 700; font-size: 1rem; }
    .bank-code { font-size: 0.78rem; color: #7f91ac; text-transform: uppercase; font-family: ui-monospace, monospace; }
    .kv { display: flex; justify-content: space-between; font-size: 0.85rem; padding: 0.2rem 0; color: #b6c4d8; }
    .kv strong { color: #eef3f9; font-variant-numeric: tabular-nums; }
    .err-msg { margin-top: 0.5rem; font-size: 0.8rem; color: #f43f5e; word-break: break-word; }
    h2 { font-size: 1.1rem; margin: 1.5rem 0 0.75rem; }
    .table-wrap { overflow-x: auto; background: #121926; border: 1px solid #243149; border-radius: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.83rem; }
    th, td { text-align: left; padding: 0.6rem 0.85rem; border-bottom: 1px solid #1f2b41; white-space: nowrap; }
    th { color: #7f91ac; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; background: #182233; }
    tr:last-child td { border-bottom: none; }
    .st-ok { color: #10b981; font-weight: 600; }
    .st-err { color: #f43f5e; font-weight: 600; }
    .foot { margin-top: 1.75rem; font-size: 0.8rem; color: #7f91ac; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <div>
        <h1>cekkurs.my.id Status</h1>
        <p class="sub">Real-time multi-bank scraper health, poller schedules, and 24-hour uptime</p>
      </div>
      <div class="links">
        <a href="/">← Dashboard</a>
        <a href="/docs">API Docs</a>
        <a href="/status.json">status.json</a>
        <a href="/health">/health</a>
      </div>
    </div>

    <div class="banner">
      <div>
        <span id="overall-pill" class="pill">Loading…</span>
        <span id="market-label" style="margin-left:0.75rem;font-size:0.88rem;color:#b6c4d8;"></span>
      </div>
      <div id="generated-at" style="font-size:0.8rem;color:#7f91ac;"></div>
    </div>

    <div id="banks-grid" class="grid"></div>

    <h2>Recent Scrape Runs</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Time (UTC)</th>
            <th>Bank</th>
            <th>Trigger</th>
            <th>Status</th>
            <th>HTTP</th>
            <th>Rates</th>
            <th>Error</th>
          </tr>
        </thead>
        <tbody id="runs-tbody">
          <tr><td colspan="7" style="color:#7f91ac;text-align:center;padding:1.25rem;">Loading…</td></tr>
        </tbody>
      </table>
    </div>
    <p class="foot">${DISCLAIMER}</p>
  </div>
  <script>
    function mk(tag, cls, text) {
      const el = document.createElement(tag);
      if (cls) el.className = cls;
      if (text !== undefined && text !== null) el.textContent = String(text);
      return el;
    }
    function kv(label, val) {
      const row = mk("div", "kv");
      row.appendChild(mk("span", "", label));
      row.appendChild(mk("strong", "", val));
      return row;
    }
    async function load() {
      const res = await fetch("/status.json", { cache: "no-store" });
      const data = await res.json();
      const pill = document.getElementById("overall-pill");
      pill.textContent = data.overall_status || "unknown";
      pill.className = "pill " + (data.overall_status === "operational" ? "ok" : data.overall_status === "outage" ? "err" : "warn");
      document.getElementById("market-label").textContent = data.market_hours_wib ? "WIB Market Hours (Active Polling)" : "Off-Hours (Reduced Polling)";
      document.getElementById("generated-at").textContent = "Updated: " + (data.generated_at || "—");

      const grid = document.getElementById("banks-grid");
      grid.textContent = "";
      (data.banks || []).forEach((b) => {
        const card = mk("div", "card");
        const head = mk("div", "card-head");
        const left = mk("div");
        left.appendChild(mk("div", "bank-name", b.name));
        left.appendChild(mk("div", "bank-code", b.code));
        const bPill = mk("span", "pill " + (b.health === "healthy" && !b.stale ? "ok" : b.health === "failing" ? "err" : "warn"), b.stale && b.health === "healthy" ? "stale" : b.health);
        head.appendChild(left);
        head.appendChild(bPill);
        card.appendChild(head);
        card.appendChild(kv("Age", b.age_seconds !== null ? b.age_seconds + "s" : "—"));
        card.appendChild(kv("24h Uptime", b.uptime_24h_pct !== null ? b.uptime_24h_pct.toFixed(2) + "%" : "—"));
        card.appendChild(kv("24h Runs (OK/Err)", b.runs_24h.ok_runs + " / " + b.runs_24h.error_runs));
        const pollInterval = b.poller && b.poller.intervalMs ? Math.round(b.poller.intervalMs / 1000) + "s" : "—";
        card.appendChild(kv("Poll Interval", pollInterval + (b.poller && b.poller.running ? " (running)" : "")));
        card.appendChild(kv("Failures", String(b.consecutive_failures)));
        if (b.last_error) card.appendChild(mk("div", "err-msg", b.last_error));
        grid.appendChild(card);
      });

      const tbody = document.getElementById("runs-tbody");
      tbody.textContent = "";
      const runs = data.recent_runs || [];
      if (runs.length === 0) {
        const tr = mk("tr");
        const td = mk("td", "", "No scrape runs recorded yet.");
        td.colSpan = 7;
        td.style.textAlign = "center";
        td.style.color = "#7f91ac";
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }
      runs.forEach((r) => {
        const tr = mk("tr");
        tr.appendChild(mk("td", "", (r.started_at || "").replace("T", " ").slice(0, 19)));
        tr.appendChild(mk("td", "", (r.bank_code || "").toUpperCase()));
        tr.appendChild(mk("td", "", r.trigger_source || ""));
        tr.appendChild(mk("td", r.status === "error" ? "st-err" : "st-ok", r.status || ""));
        tr.appendChild(mk("td", "", r.http_status !== null ? String(r.http_status) : "—"));
        tr.appendChild(mk("td", "", String(r.rates_count ?? 0)));
        tr.appendChild(mk("td", "", r.error_message || r.error_reason || "—"));
        tbody.appendChild(tr);
      });
    }
    load().catch((err) => {
      document.getElementById("overall-pill").textContent = "error";
      document.getElementById("overall-pill").className = "pill err";
      document.getElementById("market-label").textContent = String(err);
    });
    setInterval(() => { if (document.visibilityState === "visible") load().catch(() => {}); }, 15000);
  </script>
</body>
</html>`;
}

export function createApiRouter(): Hono<{ Bindings: Env }> {
  const router = new Hono<{ Bindings: Env }>();

  // Security & CORS middleware
  router.use("*", async (c, next) => {
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Access-Control-Allow-Methods", "GET, OPTIONS");
    c.header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key");
    c.header(
      "Access-Control-Expose-Headers",
      "X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-RateLimit-Tier, Retry-After, ETag",
    );
    c.header("X-Content-Type-Options", "nosniff");

    if (c.req.method === "OPTIONS") {
      return c.body(null, 204);
    }
    await next();
  });

  // Optional API key auth + tiered rate limiting for /v1/*
  router.use("/v1/*", apiKeyAndRateLimitMiddleware);

  // GET /health
  router.get("/health", async (c) => {
    try {
      await c.env.DB.prepare("SELECT 1 AS ok").first();
      const banks = await listBanks(c.env.DB);
      const nowMs = Date.now();

      const bankStatuses: Record<
        string,
        {
          enabled: boolean;
          health: string;
          stale: boolean;
          last_ok_at: string | null;
          last_source_updated_at: string | null;
          age_seconds: number | null;
          consecutive_failures: number;
          last_error: string | null;
        }
      > = {};

      let degraded = false;
      for (const bank of banks) {
        const stale = computeIsStale(bank, nowMs);
        const isEnabled = bank.enabled === 1;
        if (isEnabled && (bank.health !== "healthy" || stale)) {
          degraded = true;
        }
        bankStatuses[bank.code] = {
          enabled: isEnabled,
          health: bank.health,
          stale,
          last_ok_at: bank.last_ok_at,
          last_source_updated_at: bank.last_source_updated_at,
          age_seconds: computeAgeSeconds(bank.last_ok_at, nowMs),
          consecutive_failures: bank.consecutive_failures,
          last_error: bank.last_error,
        };
      }

      const pollers: Record<string, PollerStatus> = {};
      if ((c.env.INGEST_MODE as string) === "do_alarm" && c.env.BCA_POLLER) {
        const adapters = listAdapters();
        await Promise.all(
          adapters.map(async (adapter) => {
            try {
              const stub = c.env.BCA_POLLER.getByName(adapter.code);
              await stub.ensureRunning(adapter.code);
              pollers[adapter.code] = await stub.getStatus();
            } catch (err) {
              console.error(
                JSON.stringify({
                  event: "health_poller_error",
                  bank_code: adapter.code,
                  message: err instanceof Error ? err.message : String(err),
                }),
              );
            }
          }),
        );
      }

      return Response.json(
        {
          ok: true,
          status: degraded ? "degraded" : "ok",
          db: "ok",
          poller: pollers.bca ?? null,
          pollers,
          banks: bankStatuses,
        },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        },
      );
    } catch (err) {
      return errorResponse(
        500,
        "db_error",
        err instanceof Error ? err.message : "Database health check failed.",
      );
    }
  });

  // GET /status.json
  router.get("/status.json", async (c) => {
    try {
      const nowMs = Date.now();
      const [banks, stats24h, recentRuns] = await Promise.all([
        listBanks(c.env.DB),
        getBank24hStats(c.env.DB, nowMs),
        getRecentScrapeRuns(c.env.DB, 30),
      ]);

      const pollers: Record<string, PollerStatus | null> = {};
      if ((c.env.INGEST_MODE as string) === "do_alarm" && c.env.BCA_POLLER) {
        const adapters = listAdapters();
        await Promise.all(
          adapters.map(async (adapter) => {
            try {
              const stub = c.env.BCA_POLLER.getByName(adapter.code);
              pollers[adapter.code] = await stub.getStatus();
            } catch {
              pollers[adapter.code] = null;
            }
          }),
        );
      }

      const enabledBanks = banks.filter((b) => b.enabled === 1);
      const allOperational =
        enabledBanks.length > 0 &&
        enabledBanks.every((b) => b.health === "healthy" && !computeIsStale(b, nowMs));
      const allFailing =
        enabledBanks.length > 0 && enabledBanks.every((b) => b.health === "failing");
      const overallStatus = allOperational
        ? "operational"
        : allFailing
          ? "outage"
          : "degraded";

      const bankItems = banks.map((bank) => {
        const stat = stats24h[bank.code] ?? {
          total_runs: 0,
          ok_runs: 0,
          error_runs: 0,
          uptime_pct: null,
        };
        return {
          code: bank.code,
          name: bank.name,
          source_url: bank.source_url,
          enabled: bank.enabled === 1,
          health: bank.health,
          stale: computeIsStale(bank, nowMs),
          age_seconds: computeAgeSeconds(bank.last_ok_at, nowMs),
          last_ok_at: bank.last_ok_at,
          last_changed_at: bank.last_changed_at,
          last_source_updated_at: bank.last_source_updated_at,
          consecutive_failures: bank.consecutive_failures,
          last_error: bank.last_error,
          uptime_24h_pct: stat.uptime_pct,
          runs_24h: stat,
          poller: pollers[bank.code] ?? null,
        };
      });

      return Response.json(
        {
          ok: true,
          service: "cekkurs.my.id",
          overall_status: overallStatus,
          market_hours_wib: isWibMarketHours(nowMs),
          generated_at: new Date(nowMs).toISOString(),
          banks: bankItems,
          recent_runs: recentRuns,
        },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        },
      );
    } catch (err) {
      return errorResponse(
        500,
        "status_error",
        err instanceof Error ? err.message : "Failed to build status payload.",
      );
    }
  });

  // GET /status
  router.get("/status", (c) => {
    return c.html(renderStatusHtml(), 200, {
      "Cache-Control": "no-store",
    });
  });

  // GET /v1/banks
  router.get("/v1/banks", async (c) => {
    return withEdgeCache(
      c.req.raw,
      "v1:banks",
      async () => {
        const banks = await listBanks(c.env.DB);
        const nowMs = Date.now();

        const items = await Promise.all(
          banks.map(async (bank) => ({
            code: bank.code,
            name: bank.name,
            source_url: bank.source_url,
            health: bank.health,
            stale: computeIsStale(bank, nowMs),
            currencies: await listBankCurrencies(c.env.DB, bank.code),
            last_ok_at: bank.last_ok_at,
            last_source_updated_at: bank.last_source_updated_at,
          })),
        );

        const primaryBank = banks[0] ?? null;
        return okResponse(
          items,
          buildMeta(
            primaryBank?.last_source_updated_at ?? null,
            primaryBank?.last_ok_at ?? null,
            items.length === 0 ? true : items.some((b) => b.stale),
          ),
        );
      },
      { maxAgeSeconds: 30, swrSeconds: 120 },
    );
  });

  // GET /v1/rates
  router.get("/v1/rates", async (c) => {
    const rawBank = c.req.query("bank");
    const bankCode = rawBank ? rawBank.trim().toLowerCase() : undefined;
    const rawCurrency = c.req.query("currency");
    const rawType = c.req.query("type");

    let rateType: RateType | undefined;
    if (rawType !== undefined && rawType.trim() !== "") {
      const normalizedType = rawType.trim().toLowerCase();
      if (!isValidRateType(normalizedType)) {
        return errorResponse(
          400,
          "invalid_rate_type",
          "Query parameter 'type' must be one of: e_rate, tt_counter, bank_notes.",
        );
      }
      rateType = normalizedType;
    }

    let currency: string | undefined;
    if (rawCurrency !== undefined && rawCurrency.trim() !== "") {
      currency = resolveCurrencyAlias(bankCode ?? "bca", rawCurrency).canonical;
    }

    const bank = bankCode
      ? await getBankStatus(c.env.DB, bankCode)
      : await getBankStatus(c.env.DB, "bca");

    const etag = buildBankEtag(
      bank,
      `rates:${bankCode ?? "all"}:${currency ?? "all"}:${rateType ?? "all"}`,
    );

    return withEdgeCache(
      c.req.raw,
      `v1:rates:${bankCode ?? "all"}:${currency ?? "all"}:${rateType ?? "all"}`,
      async () => {
        const rows = await getCurrentRates(c.env.DB, {
          bankCode,
          currency,
          rateType,
        });

        const meta = buildMeta(
          latestTimestamp(rows, "source_updated_at") ??
            bank?.last_source_updated_at ??
            null,
          latestTimestamp(rows, "fetched_at") ?? bank?.last_ok_at ?? null,
          computeIsStale(bank),
        );

        return okResponse(rows, meta);
      },
      { maxAgeSeconds: 5, swrSeconds: 15, etag },
    );
  });

  // GET /v1/rates/:bank/:currency
  router.get("/v1/rates/:bank/:currency", async (c) => {
    const bankCode = c.req.param("bank").trim().toLowerCase();
    const rawCurrency = c.req.param("currency");
    const alias = resolveCurrencyAlias(bankCode, rawCurrency);

    const offsetParsed = parseOffsetParam(c.req.query("offset_idr"));
    if (!offsetParsed.ok) {
      return errorResponse(400, "invalid_offset", offsetParsed.message);
    }
    const offsetIdr = offsetParsed.value;

    const bank = await getBankStatus(c.env.DB, bankCode);
    if (!bank) {
      return errorResponse(404, "bank_not_found", `Bank '${bankCode}' not found.`);
    }

    const etag = buildBankEtag(
      bank,
      `detail:${bankCode}:${alias.canonical}:${offsetIdr ?? "none"}`,
    );

    return withEdgeCache(
      c.req.raw,
      `v1:detail:${bankCode}:${alias.canonical}:${offsetIdr ?? "none"}`,
      async () => {
        const rows = await getCurrentRates(c.env.DB, {
          bankCode,
          currency: alias.canonical,
        });

        if (rows.length === 0) {
          return errorResponse(
            404,
            "currency_not_found",
            `Currency '${alias.requested}' not found for bank '${bankCode}'.`,
          );
        }

        const byType = new Map<RateType, CurrentRateRow>();
        for (const row of rows) {
          byType.set(row.rate_type, row);
        }

        const buildTier = (rt: RateType) => {
          const r = byType.get(rt);
          const buy = r?.buy ?? null;
          const sell = r?.sell ?? null;
          return {
            buy,
            sell,
            spread: computeSpread(buy, sell),
          };
        };

        const eRate = buildTier("e_rate");
        const ttCounter = buildTier("tt_counter");
        const bankNotes = buildTier("bank_notes");

        const estimatedWithOffset =
          offsetIdr !== undefined
            ? {
                offset_idr: offsetIdr,
                e_rate_sell:
                  eRate.sell !== null ? round4(eRate.sell + offsetIdr) : null,
                e_rate_buy:
                  eRate.buy !== null ? round4(eRate.buy + offsetIdr) : null,
              }
            : null;

        const meta = buildMeta(
          latestTimestamp(rows, "source_updated_at") ??
            bank.last_source_updated_at ??
            null,
          latestTimestamp(rows, "fetched_at") ?? bank.last_ok_at ?? null,
          computeIsStale(bank),
        );

        return okResponse(
          {
            bank: bankCode,
            currency: alias.canonical,
            requested_currency: alias.requested,
            aliased: alias.aliased,
            rates: {
              e_rate: eRate,
              tt_counter: ttCounter,
              bank_notes: bankNotes,
            },
            estimated_with_offset: estimatedWithOffset,
          },
          meta,
        );
      },
      { maxAgeSeconds: 5, swrSeconds: 15, etag },
    );
  });

  // GET /v1/rates/:bank/:currency/history
  router.get("/v1/rates/:bank/:currency/history", async (c) => {
    const bankCode = c.req.param("bank").trim().toLowerCase();
    const rawCurrency = c.req.param("currency");
    const alias = resolveCurrencyAlias(bankCode, rawCurrency);

    const rawType = (c.req.query("type") ?? "e_rate").trim().toLowerCase();
    if (!isValidRateType(rawType)) {
      return errorResponse(
        400,
        "invalid_rate_type",
        "Query parameter 'type' must be one of: e_rate, tt_counter, bank_notes.",
      );
    }

    const rawRange = (c.req.query("range") ?? "24h").trim().toLowerCase();
    const rangeMs = RANGE_MS[rawRange];
    if (!rangeMs) {
      return errorResponse(
        400,
        "invalid_range",
        "Query parameter 'range' must be one of: 24h, 7d, 30d, 90d.",
      );
    }

    const rawLimit = c.req.query("limit");
    let limit = 500;
    if (rawLimit !== undefined && rawLimit.trim() !== "") {
      const parsedLimit = Number(rawLimit);
      if (!Number.isFinite(parsedLimit)) {
        return errorResponse(
          400,
          "invalid_limit",
          "Query parameter 'limit' must be a number between 1 and 1000.",
        );
      }
      limit = Math.min(1000, Math.max(1, Math.floor(parsedLimit)));
    }

    const bank = await getBankStatus(c.env.DB, bankCode);
    if (!bank) {
      return errorResponse(404, "bank_not_found", `Bank '${bankCode}' not found.`);
    }

    const etag = buildBankEtag(
      bank,
      `history:${bankCode}:${alias.canonical}:${rawType}:${rawRange}:${limit}`,
    );

    return withEdgeCache(
      c.req.raw,
      `v1:history:${bankCode}:${alias.canonical}:${rawType}:${rawRange}:${limit}`,
      async () => {
        const sinceIso = new Date(Date.now() - rangeMs).toISOString();
        const rows = await getRateHistory(c.env.DB, {
          bankCode,
          currency: alias.canonical,
          rateType: rawType,
          sinceIso,
          limit,
        });

        // Sort ascending by recorded_at for easy charting
        const points = [...rows]
          .sort((a, b) => Date.parse(a.recorded_at) - Date.parse(b.recorded_at))
          .map((row) => ({
            buy: row.buy,
            sell: row.sell,
            source_updated_at: row.source_updated_at,
            recorded_at: row.recorded_at,
          }));

        const lastPoint = points[points.length - 1];
        const meta = buildMeta(
          lastPoint?.source_updated_at ?? bank.last_source_updated_at ?? null,
          lastPoint?.recorded_at ?? bank.last_ok_at ?? null,
          computeIsStale(bank),
        );

        return okResponse(
          {
            bank: bankCode,
            currency: alias.canonical,
            requested_currency: alias.requested,
            rate_type: rawType,
            range: rawRange,
            points,
          },
          meta,
        );
      },
      { maxAgeSeconds: 15, swrSeconds: 60, etag },
    );
  });

  // GET /v1/compare/:currency
  router.get("/v1/compare/:currency", async (c) => {
    const rawCurrency = c.req.param("currency").trim().toUpperCase();
    const rawType = (c.req.query("type") ?? "best").trim().toLowerCase();

    if (rawType !== "best" && !isValidRateType(rawType)) {
      return errorResponse(
        400,
        "invalid_rate_type",
        "Query parameter 'type' must be one of: best, e_rate, tt_counter, bank_notes.",
      );
    }

    const banks = (await listBanks(c.env.DB)).filter((b) => b.enabled === 1);
    const hashParts = banks
      .map((b) => `${b.code}:${b.last_payload_hash ?? "none"}`)
      .sort()
      .join("|");
    const etag = `compare-${rawCurrency}-${rawType}-${hashParts.slice(0, 64)}`;

    return withEdgeCache(
      c.req.raw,
      `v1:compare:${rawCurrency}:${rawType}`,
      async () => {
        const allRows = await getCurrentRates(c.env.DB, {});
        const nowMs = Date.now();
        const rowsByBankCurrency = new Map<string, Map<RateType, CurrentRateRow>>();

        for (const row of allRows) {
          const mapKey = `${row.bank_code}:${row.currency}`;
          let tierMap = rowsByBankCurrency.get(mapKey);
          if (!tierMap) {
            tierMap = new Map<RateType, CurrentRateRow>();
            rowsByBankCurrency.set(mapKey, tierMap);
          }
          tierMap.set(row.rate_type, row);
        }

        const entries: Array<{
          bank_code: string;
          bank_name: string;
          currency: string;
          requested_currency: string;
          aliased: boolean;
          rate_type: RateType;
          buy: number | null;
          sell: number | null;
          spread: number | null;
          source_updated_at: string | null;
          fetched_at: string;
          stale: boolean;
        }> = [];

        const matchedRows: CurrentRateRow[] = [];

        for (const bank of banks) {
          const alias = resolveCurrencyAlias(bank.code, rawCurrency);
          const tierMap = rowsByBankCurrency.get(`${bank.code}:${alias.canonical}`);
          if (!tierMap) continue;

          let picked: CurrentRateRow | undefined;
          if (rawType === "best") {
            for (const candidateTier of COMPARE_TIER_ORDER) {
              const row = tierMap.get(candidateTier);
              if (row && (row.buy !== null || row.sell !== null)) {
                picked = row;
                break;
              }
            }
          } else {
            const row = tierMap.get(rawType);
            if (row && (row.buy !== null || row.sell !== null)) {
              picked = row;
            }
          }

          if (!picked) continue;
          matchedRows.push(picked);
          entries.push({
            bank_code: bank.code,
            bank_name: bank.name,
            currency: alias.canonical,
            requested_currency: alias.requested,
            aliased: alias.aliased,
            rate_type: picked.rate_type,
            buy: picked.buy,
            sell: picked.sell,
            spread: computeSpread(picked.buy, picked.sell),
            source_updated_at: picked.source_updated_at,
            fetched_at: picked.fetched_at,
            stale: computeIsStale(bank, nowMs),
          });
        }

        if (entries.length === 0) {
          return errorResponse(
            404,
            "currency_not_found",
            `Currency '${rawCurrency}' not found for any enabled bank (type='${rawType}').`,
          );
        }

        entries.sort((a, b) => {
          if (a.sell === null && b.sell === null) return 0;
          if (a.sell === null) return 1;
          if (b.sell === null) return -1;
          return a.sell - b.sell;
        });

        let bestSell: {
          bank_code: string;
          bank_name: string;
          currency: string;
          rate_type: RateType;
          value: number;
        } | null = null;
        let bestBuy: {
          bank_code: string;
          bank_name: string;
          currency: string;
          rate_type: RateType;
          value: number;
        } | null = null;

        let minSell = Infinity;
        let maxSell = -Infinity;
        let sellCount = 0;

        for (const entry of entries) {
          if (entry.sell !== null) {
            sellCount += 1;
            if (entry.sell < minSell) {
              minSell = entry.sell;
              bestSell = {
                bank_code: entry.bank_code,
                bank_name: entry.bank_name,
                currency: entry.currency,
                rate_type: entry.rate_type,
                value: entry.sell,
              };
            }
            if (entry.sell > maxSell) {
              maxSell = entry.sell;
            }
          }
          if (entry.buy !== null && (bestBuy === null || entry.buy > bestBuy.value)) {
            bestBuy = {
              bank_code: entry.bank_code,
              bank_name: entry.bank_name,
              currency: entry.currency,
              rate_type: entry.rate_type,
              value: entry.buy,
            };
          }
        }

        const sellSpreadAcrossBanks =
          sellCount >= 2 ? round4(maxSell - minSell) : null;

        const meta = buildMeta(
          latestTimestamp(matchedRows, "source_updated_at"),
          latestTimestamp(matchedRows, "fetched_at"),
          entries.every((e) => e.stale),
        );

        return okResponse(
          {
            requested_currency: rawCurrency,
            type: rawType,
            banks_compared: entries.length,
            best_sell: bestSell,
            best_buy: bestBuy,
            sell_spread_across_banks: sellSpreadAcrossBanks,
            rates: entries,
          },
          meta,
        );
      },
      { maxAgeSeconds: 5, swrSeconds: 15, etag },
    );
  });

  // GET /v1/convert
  router.get("/v1/convert", async (c) => {
    const bankCode = (c.req.query("bank") ?? "bca").trim().toLowerCase();
    const rawFrom = c.req.query("from");
    const rawTo = c.req.query("to");
    const rawAmount = c.req.query("amount");
    const rawType = (c.req.query("type") ?? "e_rate").trim().toLowerCase();

    if (!rawFrom || !rawTo) {
      return errorResponse(
        400,
        "missing_currency",
        "Query parameters 'from' and 'to' are required.",
      );
    }

    if (!isValidRateType(rawType)) {
      return errorResponse(
        400,
        "invalid_rate_type",
        "Query parameter 'type' must be one of: e_rate, tt_counter, bank_notes.",
      );
    }

    const amount = rawAmount !== undefined ? Number(rawAmount) : NaN;
    if (!Number.isFinite(amount) || amount <= 0) {
      return errorResponse(
        400,
        "invalid_amount",
        "Query parameter 'amount' must be a finite number greater than 0.",
      );
    }

    const offsetParsed = parseOffsetParam(c.req.query("offset_idr"));
    if (!offsetParsed.ok) {
      return errorResponse(400, "invalid_offset", offsetParsed.message);
    }
    const offsetIdr = offsetParsed.value ?? 0;

    const fromAlias = resolveCurrencyAlias(bankCode, rawFrom);
    const toAlias = resolveCurrencyAlias(bankCode, rawTo);

    const bank = await getBankStatus(c.env.DB, bankCode);
    if (!bank) {
      return errorResponse(404, "bank_not_found", `Bank '${bankCode}' not found.`);
    }

    const rows = await getCurrentRates(c.env.DB, {
      bankCode,
      rateType: rawType,
    });
    const byCurrency = new Map<string, CurrentRateRow>();
    for (const row of rows) {
      byCurrency.set(row.currency, row);
    }

    let rateUsed: number;
    let result: number;

    if (fromAlias.canonical === toAlias.canonical) {
      rateUsed = 1;
      result = amount;
    } else if (fromAlias.canonical === "IDR") {
      const toRow = byCurrency.get(toAlias.canonical);
      if (!toRow || toRow.sell === null) {
        return errorResponse(
          404,
          "rate_not_found",
          `No '${rawType}' sell rate available for '${toAlias.canonical}'.`,
        );
      }
      const effectiveSell = toRow.sell + offsetIdr;
      if (!Number.isFinite(effectiveSell) || effectiveSell <= 0) {
        return errorResponse(
          400,
          "invalid_effective_rate",
          "Effective sell rate after offset_idr must be greater than 0.",
        );
      }
      rateUsed = round4(effectiveSell);
      result = round4(amount / effectiveSell);
    } else if (toAlias.canonical === "IDR") {
      const fromRow = byCurrency.get(fromAlias.canonical);
      if (!fromRow || fromRow.buy === null) {
        return errorResponse(
          404,
          "rate_not_found",
          `No '${rawType}' buy rate available for '${fromAlias.canonical}'.`,
        );
      }
      rateUsed = fromRow.buy;
      result = round4(amount * fromRow.buy);
    } else {
      const fromRow = byCurrency.get(fromAlias.canonical);
      const toRow = byCurrency.get(toAlias.canonical);
      if (!fromRow || fromRow.buy === null) {
        return errorResponse(
          404,
          "rate_not_found",
          `No '${rawType}' buy rate available for '${fromAlias.canonical}'.`,
        );
      }
      if (!toRow || toRow.sell === null) {
        return errorResponse(
          404,
          "rate_not_found",
          `No '${rawType}' sell rate available for '${toAlias.canonical}'.`,
        );
      }
      const toEffectiveSell = toRow.sell + offsetIdr;
      if (!Number.isFinite(toEffectiveSell) || toEffectiveSell <= 0) {
        return errorResponse(
          400,
          "invalid_effective_rate",
          "Effective sell rate after offset_idr must be greater than 0.",
        );
      }
      const idrValue = amount * fromRow.buy;
      rateUsed = round6(fromRow.buy / toEffectiveSell);
      result = round4(idrValue / toEffectiveSell);
    }

    const meta = buildMeta(
      latestTimestamp(rows, "source_updated_at") ??
        bank.last_source_updated_at ??
        null,
      latestTimestamp(rows, "fetched_at") ?? bank.last_ok_at ?? null,
      computeIsStale(bank),
    );

    return okResponse(
      {
        bank: bankCode,
        from: fromAlias.canonical,
        to: toAlias.canonical,
        amount,
        rate_type: rawType,
        rate_used: rateUsed,
        offset_idr: offsetIdr,
        result,
        requested_from: fromAlias.requested,
        requested_to: toAlias.requested,
      },
      meta,
    );
  });

  // GET /openapi.json
  router.get("/openapi.json", (c) => {
    return Response.json(openApiSpec, {
      status: 200,
      headers: {
        "Cache-Control": "public, max-age=300",
      },
    });
  });

  // GET /docs
  router.get("/docs", (c) => {
    return c.html(renderDocsHtml(), 200);
  });

  return router;
}
