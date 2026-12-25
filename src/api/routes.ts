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

const SHARED_SUBPAGE_CSS = `
  :root, [data-theme="dark"] {
    color-scheme: dark;
    --bg: #020617; --bg-subtle: #090d1a; --surface: #0e1223; --surface-glass: rgba(14,18,35,0.85);
    --surface-2: #1a1e2f; --surface-hover: #232a40; --border: #26324a; --border-strong: #334155;
    --text: #f8fafc; --text-secondary: #cbd5e1; --text-muted: #94a3b8;
    --accent: #22c55e; --accent-soft: rgba(34,197,94,0.14); --accent-border: rgba(34,197,94,0.48);
    --on-accent: #052010; --sky: #38bdf8; --sky-soft: rgba(56,189,248,0.14); --sky-border: rgba(56,189,248,0.42);
    --amber: #f59e0b; --amber-soft: rgba(245,158,11,0.14); --amber-border: rgba(245,158,11,0.42);
    --rose: #ef4444; --rose-soft: rgba(239,68,68,0.14); --rose-border: rgba(239,68,68,0.45);
    --bar-track: #1e293b; --shadow-sm: 0 2px 10px rgba(0,0,0,0.32);
    --bg-radial: radial-gradient(900px 420px at 14% -8%, rgba(34,197,94,0.07), transparent 60%),
                 radial-gradient(760px 360px at 88% -6%, rgba(56,189,248,0.06), transparent 58%);
  }
  [data-theme="light"] {
    color-scheme: light;
    --bg: #f8fafc; --bg-subtle: #f1f5f9; --surface: #ffffff; --surface-glass: rgba(255,255,255,0.88);
    --surface-2: #f1f5f9; --surface-hover: #e2e8f0; --border: #cbd5e1; --border-strong: #94a3b8;
    --text: #0f172a; --text-secondary: #334155; --text-muted: #475569;
    --accent: #15803d; --accent-soft: rgba(21,128,61,0.1); --accent-border: rgba(21,128,61,0.45);
    --on-accent: #ffffff; --sky: #0369a1; --sky-soft: rgba(3,105,161,0.1); --sky-border: rgba(3,105,161,0.4);
    --amber: #b45309; --amber-soft: rgba(180,83,9,0.1); --amber-border: rgba(180,83,9,0.38);
    --rose: #dc2626; --rose-soft: rgba(220,38,38,0.1); --rose-border: rgba(220,38,38,0.4);
    --bar-track: #e2e8f0; --shadow-sm: 0 1px 4px rgba(15,23,42,0.06);
    --bg-radial: radial-gradient(900px 420px at 14% -8%, rgba(21,128,61,0.05), transparent 60%),
                 radial-gradient(760px 360px at 88% -6%, rgba(3,105,161,0.05), transparent 58%);
  }
  *, *::before, *::after { box-sizing: border-box; }
  html { scroll-padding-top: 88px; overflow-x: clip; }
  body {
    margin: 0; font-family: "Fira Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 14px; line-height: 1.5; background-color: var(--bg); background-image: var(--bg-radial);
    background-attachment: fixed; color: var(--text); min-height: 100vh; overflow-x: clip;
  }
  .mono { font-family: "Fira Code", ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
  .skip-link { position: fixed; top: -100px; left: 16px; z-index: 1000; padding: 10px 16px; border-radius: 8px; background: var(--accent); color: var(--on-accent); font-weight: 700; text-decoration: none; }
  .skip-link:focus { top: 12px; outline: 2px solid var(--text); outline-offset: 2px; }
  a:focus-visible, button:focus-visible { outline: 2px solid var(--sky); outline-offset: 2px; }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 12px 20px 48px; }
  .topbar {
    position: sticky; top: 10px; z-index: 50; display: flex; flex-wrap: wrap; align-items: center;
    justify-content: space-between; gap: 12px 16px; padding: 10px 14px; margin-bottom: 20px;
    background: var(--surface-glass); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
    border: 1px solid var(--border); border-radius: 14px; box-shadow: var(--shadow-sm);
  }
  .brand-link { display: inline-flex; align-items: center; gap: 10px; color: var(--text); text-decoration: none; }
  .brand-mark { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 9px; background: var(--accent-soft); border: 1px solid var(--accent-border); color: var(--accent); }
  .brand-text { display: flex; flex-direction: column; line-height: 1.15; }
  .brand-name { font-family: "Fira Code", monospace; font-weight: 700; font-size: 15px; }
  .brand-sub { font-size: 10.5px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.08em; }
  .topbar-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .topbar-nav { display: inline-flex; align-items: center; gap: 4px; padding: 3px; border-radius: 10px; background: var(--surface-2); border: 1px solid var(--border); }
  .nav-link { display: inline-flex; align-items: center; height: 28px; padding: 0 11px; border-radius: 7px; color: var(--text-secondary); font-size: 12.5px; font-weight: 600; text-decoration: none; white-space: nowrap; }
  .nav-link:hover { background: var(--surface-hover); color: var(--text); }
  .nav-link.is-current { background: var(--surface); color: var(--accent); box-shadow: var(--shadow-sm); }
  .theme-btn { display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: 9px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text); cursor: pointer; }
  .theme-btn:hover { background: var(--surface-hover); border-color: var(--border-strong); }
  [data-theme="dark"] .icon-sun { display: block; } [data-theme="dark"] .icon-moon { display: none; }
  [data-theme="light"] .icon-sun { display: none; } [data-theme="light"] .icon-moon { display: block; }
  h1 { margin: 0 0 4px; font-family: "Fira Code", monospace; font-size: 24px; letter-spacing: -0.02em; }
  .page-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; margin-bottom: 18px; }
  .sub { color: var(--text-muted); margin: 0; font-size: 13.5px; }
  .pill-links { display: flex; gap: 8px; flex-wrap: wrap; }
  .pill-link { display: inline-flex; align-items: center; height: 30px; padding: 0 11px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--sky); font-family: "Fira Code", monospace; font-size: 12px; text-decoration: none; }
  .pill-link:hover { background: var(--surface-hover); border-color: var(--border-strong); }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 18px; box-shadow: var(--shadow-sm); }
  .foot { margin-top: 28px; padding-top: 16px; border-top: 1px solid var(--border); font-size: 12px; color: var(--text-muted); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; }
  .foot a { color: var(--sky); text-decoration: none; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; } }
  @media (max-width: 720px) { .wrap { padding: 10px 12px 32px; } .topbar { top: 6px; } }
`;

function renderSubpageTopbar(active: "status" | "docs"): string {
  return `<a href="#main-content" class="skip-link">Skip to main content</a>
  <header class="topbar" role="banner">
    <a href="/" class="brand-link" aria-label="cekkurs.my.id home">
      <span class="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M4 17l5-6 4 4 7-9"/><path d="M16 6h4v4"/></svg>
      </span>
      <span class="brand-text">
        <span class="brand-name">cekkurs.my.id</span>
        <span class="brand-sub">Multi-Bank Live FX</span>
      </span>
    </a>
    <div class="topbar-right">
      <nav class="topbar-nav" aria-label="Primary">
        <a href="/" class="nav-link">Dashboard</a>
        <a href="/status" class="nav-link${active === "status" ? " is-current" : ""}"${active === "status" ? ' aria-current="page"' : ""}>Status</a>
        <a href="/docs" class="nav-link${active === "docs" ? " is-current" : ""}"${active === "docs" ? ' aria-current="page"' : ""}>API Docs</a>
      </nav>
      <button id="theme-toggle" class="theme-btn" type="button" title="Toggle light or dark theme" aria-label="Toggle light or dark theme">
        <svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="15" height="15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
        <svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="15" height="15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
      </button>
    </div>
  </header>`;
}

const SUBPAGE_THEME_HEAD_SCRIPT = `<link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Fira+Code:wght@400;500;600;700&family=Fira+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='8' fill='%23020617'/><rect x='1' y='1' width='30' height='30' rx='7' fill='none' stroke='%2322C55E' stroke-width='2'/><path d='M8 21l5-6 4 4 7-9' fill='none' stroke='%2322C55E' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round'/><circle cx='24' cy='10' r='2' fill='%2322C55E'/></svg>">
  <script>try{const t=JSON.parse(localStorage.getItem("kurs_theme"));if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t);}catch{}</script>`;

const SUBPAGE_THEME_TOGGLE_JS = `document.getElementById("theme-toggle").addEventListener("click",()=>{const next=document.documentElement.getAttribute("data-theme")==="light"?"dark":"light";document.documentElement.setAttribute("data-theme",next);try{localStorage.setItem("kurs_theme",JSON.stringify(next));}catch{}});`;

function renderDocsHtml(): string {
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>cekkurs.my.id — API Docs</title>
  ${SUBPAGE_THEME_HEAD_SCRIPT}
  <style>
    ${SHARED_SUBPAGE_CSS}
    .auth-note {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 18px;
      padding: 13px 16px; border-radius: 12px; background: var(--surface); border: 1px solid var(--border);
      margin-bottom: 16px; font-size: 13px; color: var(--text-secondary);
    }
    .auth-note code { font-family: "Fira Code", monospace; color: var(--accent); background: var(--accent-soft); padding: 1px 6px; border-radius: 5px; font-size: 12px; }
    .ep-card { margin-bottom: 12px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
    .method {
      display: inline-block; font-family: "Fira Code", monospace; font-size: 11px; font-weight: 700;
      padding: 2px 8px; border-radius: 6px; background: var(--accent-soft); color: var(--accent);
      border: 1px solid var(--accent-border);
    }
    .path { font-family: "Fira Code", monospace; font-size: 13.5px; font-weight: 600; word-break: break-word; }
    .summary { color: var(--text-muted); font-size: 13px; margin: 7px 0 0; }
    .btn-group { display: flex; gap: 6px; }
    .btn {
      display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 11px;
      border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2);
      color: var(--text); font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .btn:hover { background: var(--surface-hover); border-color: var(--border-strong); }
    .btn-primary { background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent); }
    .btn-primary:hover { background: rgba(34,197,94,0.22); }
    .params { margin-top: 8px; font-size: 12px; color: var(--text-secondary); }
    .params code { font-family: "Fira Code", monospace; color: var(--sky); }
    .curl-box {
      margin-top: 9px; padding: 8px 11px; border-radius: 8px; background: var(--bg-subtle);
      border: 1px solid var(--border); font-family: "Fira Code", monospace; font-size: 11.5px;
      color: var(--text-secondary); overflow-x: auto; white-space: nowrap;
    }
    pre {
      margin: 10px 0 0; padding: 11px 12px; border-radius: 8px; background: var(--bg-subtle);
      border: 1px solid var(--border); overflow-x: auto; font-family: "Fira Code", monospace;
      font-size: 11.5px; line-height: 1.5; max-height: 320px; display: none; color: var(--text);
    }
  </style>
</head>
<body>
  <div class="wrap">
    ${renderSubpageTopbar("docs")}
    <main id="main-content" tabindex="-1">
      <div class="page-head">
        <div>
          <h1>cekkurs.my.id API</h1>
          <p class="sub">Unofficial, indicative Indonesian multi-bank FX rate API (BCA, CIMB Niaga, OCBC Indonesia).</p>
        </div>
        <div class="pill-links">
          <a class="pill-link" href="/openapi.json">openapi.json</a>
          <a class="pill-link" href="/status.json">status.json</a>
          <a class="pill-link" href="/health">/health</a>
        </div>
      </div>
      <div class="auth-note">
        <div><strong>Rate Limiting:</strong> Anonymous requests default to <code>60 req/min</code> per IP. Pass optional <code>X-API-Key: kk_live_...</code> for higher tiers.</div>
        <div class="mono" style="font-size:11.5px;color:var(--text-muted);">Base: https://api.cekkurs.my.id</div>
      </div>
      <div id="endpoints" class="card">Loading OpenAPI 3.1 specification…</div>
    </main>
    <footer class="foot">
      <span>${DISCLAIMER}</span>
      <span><a href="/">Dashboard</a> · <a href="/status">Status</a> · <a href="/openapi.json">OpenAPI 3.1</a></span>
    </footer>
  </div>
  <script>
    ${SUBPAGE_THEME_TOGGLE_JS}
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
        root.className = "";
        root.textContent = "";
        Object.entries(spec.paths || {}).forEach(([path, methods]) => {
          Object.entries(methods).forEach(([method, op]) => {
            const card = document.createElement("div");
            card.className = "card ep-card";
            const row = document.createElement("div");
            row.className = "row";
            const left = document.createElement("div");
            left.className = "left";
            const badge = document.createElement("span");
            badge.className = "method";
            badge.textContent = method.toUpperCase();
            const pathEl = document.createElement("span");
            pathEl.className = "path";
            pathEl.textContent = path;
            left.appendChild(badge);
            left.appendChild(pathEl);

            const sampleUrl = SAMPLES[path] || path;
            const curlCmd = 'curl -s "https://api.cekkurs.my.id' + sampleUrl + '"';
            const btns = document.createElement("div");
            btns.className = "btn-group";
            const copyBtn = document.createElement("button");
            copyBtn.className = "btn";
            copyBtn.type = "button";
            copyBtn.textContent = "Copy curl";
            copyBtn.addEventListener("click", async () => {
              try {
                await navigator.clipboard.writeText(curlCmd);
                copyBtn.textContent = "Copied";
                setTimeout(() => { copyBtn.textContent = "Copy curl"; }, 1200);
              } catch {}
            });

            const btn = document.createElement("button");
            btn.className = "btn btn-primary";
            btn.type = "button";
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

            btns.appendChild(copyBtn);
            btns.appendChild(btn);
            row.appendChild(left);
            row.appendChild(btns);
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
                if (idx < op.parameters.length - 1) pDiv.appendChild(document.createTextNode(", "));
              });
              card.appendChild(pDiv);
            }

            const curlBox = document.createElement("div");
            curlBox.className = "curl-box";
            curlBox.textContent = curlCmd;
            card.appendChild(curlBox);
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
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>cekkurs.my.id — Service Status</title>
  ${SUBPAGE_THEME_HEAD_SCRIPT}
  <style>
    ${SHARED_SUBPAGE_CSS}
    .banner {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
      padding: 15px 18px; border-radius: 14px; border: 1px solid var(--border); background: var(--surface); margin-bottom: 16px;
    }
    .banner-left { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
      font-family: "Fira Code", monospace; font-size: 11px; font-weight: 700; text-transform: uppercase;
      letter-spacing: 0.04em; background: var(--surface-2); color: var(--text-secondary); border: 1px solid var(--border);
    }
    .pill-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .pill.ok { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-border); }
    .pill.warn { background: var(--amber-soft); color: var(--amber); border-color: var(--amber-border); }
    .pill.err { background: var(--rose-soft); color: var(--rose); border-color: var(--rose-border); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; margin-bottom: 22px; }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 12px; }
    .bank-name { font-weight: 700; font-size: 15px; }
    .bank-code { font-size: 11px; color: var(--text-muted); text-transform: uppercase; font-family: "Fira Code", monospace; }
    .uptime-bar { height: 7px; border-radius: 999px; background: var(--bar-track); overflow: hidden; margin: 10px 0 12px; }
    .uptime-fill { height: 100%; border-radius: 999px; background: var(--accent); }
    .uptime-fill.warn { background: var(--amber); }
    .uptime-fill.err { background: var(--rose); }
    .kv { display: flex; justify-content: space-between; font-size: 12.5px; padding: 4px 0; color: var(--text-secondary); border-bottom: 1px solid rgba(148,163,184,0.1); }
    .kv:last-of-type { border-bottom: none; }
    .kv strong { font-family: "Fira Code", monospace; color: var(--text); font-weight: 600; }
    .err-msg { margin-top: 8px; padding: 6px 8px; border-radius: 6px; background: var(--rose-soft); font-size: 11.5px; color: var(--rose); word-break: break-word; }
    h2 { font-family: "Fira Code", monospace; font-size: 15px; margin: 0 0 10px; }
    .table-wrap { overflow-x: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 14px; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    th, td { text-align: left; padding: 10px 14px; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { color: var(--text-muted); font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; background: var(--surface-2); }
    td.mono-cell { font-family: "Fira Code", monospace; font-variant-numeric: tabular-nums; }
    tr:last-child td { border-bottom: none; }
    .st-ok { color: var(--accent); font-weight: 700; font-family: "Fira Code", monospace; }
    .st-err { color: var(--rose); font-weight: 700; font-family: "Fira Code", monospace; }
  </style>
</head>
<body>
  <div class="wrap">
    ${renderSubpageTopbar("status")}
    <main id="main-content" tabindex="-1">
      <div class="page-head">
        <div>
          <h1>Service Status</h1>
          <p class="sub">Real-time multi-bank scraper health, poller schedules, and 24-hour uptime</p>
        </div>
        <div class="pill-links">
          <a class="pill-link" href="/status.json">status.json</a>
          <a class="pill-link" href="/health">/health</a>
        </div>
      </div>

      <div class="banner" role="status" aria-live="polite">
        <div class="banner-left">
          <span id="overall-pill" class="pill"><span class="pill-dot" aria-hidden="true"></span><span id="overall-text">Loading…</span></span>
          <span id="market-label" style="font-size:13px;color:var(--text-secondary);"></span>
        </div>
        <div id="generated-at" class="mono" style="font-size:11.5px;color:var(--text-muted);"></div>
      </div>

      <div id="banks-grid" class="grid"></div>

      <h2>Recent Scrape Runs</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Time (UTC)</th>
              <th scope="col">Bank</th>
              <th scope="col">Trigger</th>
              <th scope="col">Status</th>
              <th scope="col">HTTP</th>
              <th scope="col">Rates</th>
              <th scope="col">Error</th>
            </tr>
          </thead>
          <tbody id="runs-tbody">
            <tr><td colspan="7" style="color:var(--text-muted);text-align:center;padding:24px;">Loading…</td></tr>
          </tbody>
        </table>
      </div>
    </main>
    <footer class="foot">
      <span>${DISCLAIMER}</span>
      <span><a href="/">Dashboard</a> · <a href="/docs">API Docs</a> · <a href="/status.json">status.json</a></span>
    </footer>
  </div>
  <script>
    ${SUBPAGE_THEME_TOGGLE_JS}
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
      const text = document.getElementById("overall-text");
      const st = data.overall_status || "unknown";
      text.textContent = st;
      pill.className = "pill " + (st === "operational" ? "ok" : st === "outage" ? "err" : "warn");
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
        const bCls = b.health === "healthy" && !b.stale ? "ok" : b.health === "failing" ? "err" : "warn";
        const bPill = mk("span", "pill " + bCls);
        bPill.appendChild(mk("span", "pill-dot"));
        bPill.appendChild(mk("span", "", b.stale && b.health === "healthy" ? "stale" : b.health));
        head.appendChild(left);
        head.appendChild(bPill);
        card.appendChild(head);

        const up = b.uptime_24h_pct !== null ? Math.max(0, Math.min(100, b.uptime_24h_pct)) : 0;
        const bar = mk("div", "uptime-bar");
        const fill = mk("div", "uptime-fill" + (up < 90 ? " err" : up < 99 ? " warn" : ""));
        fill.style.width = (b.uptime_24h_pct !== null ? up : 0) + "%";
        bar.appendChild(fill);
        card.appendChild(bar);

        card.appendChild(kv("24h Uptime", b.uptime_24h_pct !== null ? b.uptime_24h_pct.toFixed(2) + "%" : "—"));
        card.appendChild(kv("Age", b.age_seconds !== null ? b.age_seconds + "s" : "—"));
        card.appendChild(kv("24h Runs (OK/Err)", b.runs_24h.ok_runs + " / " + b.runs_24h.error_runs));
        const pollInterval = b.poller && b.poller.intervalMs ? Math.round(b.poller.intervalMs / 1000) + "s" : "—";
        card.appendChild(kv("Poll Interval", pollInterval + (b.poller && b.poller.running ? " · active" : "")));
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
        td.style.color = "var(--text-muted)";
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }
      runs.forEach((r) => {
        const tr = mk("tr");
        tr.appendChild(mk("td", "mono-cell", (r.started_at || "").replace("T", " ").slice(0, 19)));
        tr.appendChild(mk("td", "mono-cell", (r.bank_code || "").toUpperCase()));
        tr.appendChild(mk("td", "mono-cell", r.trigger_source || ""));
        tr.appendChild(mk("td", r.status === "error" ? "st-err" : "st-ok", r.status || ""));
        tr.appendChild(mk("td", "mono-cell", r.http_status !== null ? String(r.http_status) : "—"));
        tr.appendChild(mk("td", "mono-cell", String(r.rates_count ?? 0)));
        tr.appendChild(mk("td", "", r.error_message || r.error_reason || "—"));
        tbody.appendChild(tr);
      });
    }
    load().catch((err) => {
      document.getElementById("overall-text").textContent = "error";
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
