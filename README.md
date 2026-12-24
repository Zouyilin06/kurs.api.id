# kurs.api.id

Serverless Bank BCA (and multi-bank Indonesian) FX rate tracker, dashboard, and public-ready REST API running on **Cloudflare Workers + D1**.

**Live Dashboard:** https://cekkurs.my.id  
**API Base URL:** https://api.cekkurs.my.id (fallback: https://kurs-api-id.wilsondharmazou.workers.dev)  
**Interactive Docs:** https://cekkurs.my.id/docs  
**OpenAPI 3.1 Spec:** https://api.cekkurs.my.id/openapi.json  
**Health Check:** https://cekkurs.my.id/health

> **Disclaimer:** This service publishes indicative snapshots parsed from public bank rate pages. It is unofficial and is not affiliated with, endorsed by, or sponsored by PT Bank Central Asia Tbk. Always verify final execution rates directly in myBCA / KlikBCA before transacting.

---

## Features

- **Real-time BCA coverage** for all 18 currencies (`USD`, `SGD`, `EUR`, `AUD`, `DKK`, `SEK`, `CAD`, `CHF`, `NZD`, `GBP`, `HKD`, `JPY`, `SAR`, `CNH`, `MYR`, `THB`, `KRW`, `AED`).
- **All 3 rate tiers:** `e_rate`, `tt_counter`, and `bank_notes` (`0.00` unquoted cells normalized to `null`).
- **Currency alias resolution:** `RMB` and `CNY` resolve automatically to `CNH` for BCA while preserving `requested_currency`.
- **myBCA offset estimation:** Pass `?offset_idr=-9` to estimate effective transaction rates alongside the published website rate.
- **Deduplicated historical snapshots:** Identical payloads are hashed with SHA-256 and skipped in `rate_snapshots`, keeping D1 storage lean and history charts accurate.
- **Anomaly & sanity guards:** Zod validation rejects malformed quotes, wide spreads (`>= 25%`), missing anchor currencies (`USD`, `SGD`, `CNH`), and single-tick jumps `> 10%` while preserving the last known good rates.
- **Edge caching & ETags:** `Cache-Control: public, max-age=5, stale-while-revalidate=15` on live rate endpoints (`15s` on history, `30s` on banks) with `If-None-Match` → `304 Not Modified`.
- **Zero-build dashboard at `/`:** Fintech dark/light UI with pinned `CNH` hero card, myBCA offset input, dashboard-only target price alerts (Browser Notification + subtle chime), inline SVG history chart (`24h | 7d | 30d`), bidirectional converter, sortable currency board, and **10s live auto-refresh**.

---

## API Endpoints

All successful JSON responses use the standard envelope:

```json
{
  "ok": true,
  "data": "...",
  "meta": {
    "source_updated_at": "2026-12-24T07:27:00.000Z",
    "fetched_at": "2026-12-24T07:30:00.000Z",
    "stale": false,
    "indicative": true,
    "unofficial": true,
    "disclaimer": "Indicative snapshot from public bank rate pages; not affiliated with PT Bank Central Asia Tbk."
  }
}
```

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Worker & D1 health plus per-bank freshness status |
| `GET` | `/v1/banks` | Supported banks, currencies, and last update timestamps |
| `GET` | `/v1/rates` | List current rates (filters: `bank`, `currency`, `type`) |
| `GET` | `/v1/rates/:bank/:currency` | All 3 tiers + spread; optional `offset_idr` (`-500..500`) |
| `GET` | `/v1/rates/:bank/:currency/history` | Historical snapshots (`type`, `range=24h\|7d\|30d\|90d`, `limit=1..1000`) |
| `GET` | `/v1/convert` | Convert `IDR <-> FX` or `FX <-> FX` cross via IDR (`from`, `to`, `amount`, `type`, `offset_idr`) |
| `GET` | `/openapi.json` | OpenAPI 3.1.0 specification |
| `GET` | `/docs` | Standalone API docs & try-it explorer |
| `POST` | `/internal/ingest` | Protected fallback ingest endpoint (`Authorization: Bearer <INGEST_SECRET>`) |

### Examples

**curl:**

```bash
# All BCA e-Rate quotes
curl -s "https://kurs-api-id.wilsondharmazou.workers.dev/v1/rates?bank=bca&type=e_rate"

# RMB alias -> CNH with myBCA -9 IDR offset
curl -s "https://kurs-api-id.wilsondharmazou.workers.dev/v1/rates/bca/RMB?offset_idr=-9"

# 7-day CNH e-Rate history
curl -s "https://kurs-api-id.wilsondharmazou.workers.dev/v1/rates/bca/CNH/history?type=e_rate&range=7d"

# Convert 10,000,000 IDR to CNH with -9 IDR offset
curl -s "https://kurs-api-id.wilsondharmazou.workers.dev/v1/convert?bank=bca&from=IDR&to=CNH&amount=10000000&type=e_rate&offset_idr=-9"
```

**JavaScript / TypeScript:**

```ts
const res = await fetch(
  "https://kurs-api-id.wilsondharmazou.workers.dev/v1/rates/bca/CNH?offset_idr=-9"
);
const { data, meta } = await res.json();
console.log("e-Rate Sell:", data.rates.e_rate.sell);
console.log("Est. myBCA Sell:", data.estimated_with_offset.e_rate_sell);
console.log("Source Updated (UTC):", meta.source_updated_at);
```

**Python:**

```python
import urllib.request
import json

url = "https://kurs-api-id.wilsondharmazou.workers.dev/v1/convert?bank=bca&from=IDR&to=CNH&amount=10000000&type=e_rate&offset_idr=-9"
with urllib.request.urlopen(url) as resp:
    payload = json.load(resp)

print("Rate used:", payload["data"]["rate_used"])
print("Estimated CNH:", payload["data"]["result"])
```

---

## Architecture

- **Runtime:** Cloudflare Workers (`compatibility_date: 2026-11-17`, `nodejs_compat`) with Static Assets (`./public`).
- **Database:** Cloudflare D1 (`kurs-api-id-db`) storing `banks`, `current_rates`, `rate_snapshots`, `scrape_runs`, and future-ready `alert_rules`, `alert_events`, `api_keys`.
- **Market-hours-aware Poller (`do_alarm`, active default):** A SQLite-backed Durable Object (`BcaPollerDO`, Free Plan eligible) continuously scrapes BCA via Durable Object Alarms, polling every **10 seconds** during Mon–Fri `08:00–17:59 WIB` (Jakarta FX hours) and every **5 minutes** during evenings, nights, and weekends to cut daily BCA requests by ~60%. HTML is streamed through a CPU-optimized `HTMLRewriter` parser. Per-row diff upserts write only changed currencies to `current_rates`, while `rate_snapshots` and unchanged heartbeats are throttled to 60s to stay safely within D1 Free Plan limits. On `403`/`429`/WAF responses, it adaptively backs off (`30s → 60s → 300s`, never shorter than the scheduled interval for the current market-hours state) and snaps back on recovery.
- **Self-healing Watchdog:** A 5-minute Cron Trigger (`*/5 * * * *`) and `GET /health` call `ensureRunning()` on `BcaPollerDO` so polling auto-starts immediately after deploy and self-heals if an alarm is ever cleared.
- **Path B — GitHub Actions Fallback (`gha_ingest`, manual):** `.github/workflows/ingest-fallback.yml` (`workflow_dispatch` only by default) fetches BCA HTML from a GitHub Actions runner and `POST`s normalized quotes to `/internal/ingest` authenticated with `INGEST_SECRET` using SHA-256 + `crypto.subtle.timingSafeEqual`.
- **Health state machine:** Failed scrapes never overwrite `current_rates`. `banks.health` transitions `healthy` → `degraded` (1–2 consecutive failures) → `failing` (≥ 3 consecutive failures).

---

## Local Development & Testing

```bash
# Install dependencies
npm ci

# Generate Worker environment types
npx wrangler types

# Apply D1 migrations locally
npm run db:migrate:local

# Start local dev server
npm run dev

# Typecheck and run Vitest (Miniflare + D1) suite
npm run typecheck
npm test
```

> On Windows PowerShell, if execution policy blocks `npm`/`npx` shims, run `npm.cmd` and `npx.cmd`.

---

## Adding a New Bank Adapter

1. Create `src/adapters/<bank>/parser.ts`, `validator.ts`, and `index.ts` implementing `BankAdapter` from `src/adapters/types.ts`.
2. Register the adapter instance in `src/adapters/registry.ts`.
3. Add currency aliases (if needed) in `src/api/aliases.ts`.
4. Seed the bank row in a new D1 migration under `migrations/` (e.g. `0002_add_mandiri.sql`).
5. Add unit tests using a captured HTML fixture under `test/fixtures/`.

---

## GitHub Actions Secrets (Auto-Deploy & Fallback)

`.github/workflows/deploy.yml` runs on pushes to `main` and automatically checks whether Cloudflare secrets are present. If not configured yet, it logs a warning and exits cleanly instead of failing.

To enable automatic D1 migration & deployment, add these repository secrets under **Settings → Secrets and variables → Actions**:

| Secret | Used By | Purpose |
| :--- | :--- | :--- |
| `CLOUDFLARE_API_TOKEN` | `deploy.yml` | API token with Workers Scripts Edit & D1 Edit permissions |
| `CLOUDFLARE_ACCOUNT_ID` | `deploy.yml` | Target Cloudflare account ID |
| `INGEST_SECRET` | `ingest-fallback.yml` | Bearer token matching the Worker's `INGEST_SECRET` secret (`wrangler secret put INGEST_SECRET`) |

Set the matching Worker secret via:

```bash
npx wrangler secret put INGEST_SECRET
```
