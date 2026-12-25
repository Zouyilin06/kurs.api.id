# kurs.api.id (cekkurs.my.id)

Serverless multi-bank Indonesian FX rate tracker, cross-bank comparison dashboard, and public-ready REST API running on **Cloudflare Workers + D1 + SQLite Durable Objects**.

**Live Dashboard:** https://cekkurs.my.id  
**API Base URL:** https://api.cekkurs.my.id (fallback: https://kurs-api-id.wilsondharmazou.workers.dev)  
**Service Status:** https://cekkurs.my.id/status (JSON: https://cekkurs.my.id/status.json)  
**Interactive Docs:** https://cekkurs.my.id/docs  
**OpenAPI 3.1 Spec:** https://api.cekkurs.my.id/openapi.json  
**Health Check:** https://cekkurs.my.id/health

> **Disclaimer:** This service publishes indicative snapshots parsed from public bank rate pages. It is unofficial and is not affiliated with, endorsed by, or sponsored by PT Bank Central Asia Tbk, PT Bank CIMB Niaga Tbk, PT Bank OCBC NISP Tbk, or any listed bank. Always verify final execution rates directly in your bank's app before transacting.

---

## Supported Banks

| Code | Bank | Primary Tier | Currencies | RMB Code | Market-Hours Poll |
| :--- | :--- | :--- | :---: | :---: | :---: |
| `bca` | Bank Central Asia | `e_rate` (+ `tt_counter`, `bank_notes`) | 18 | `CNH` | 10s (5m off-hours) |
| `cimb` | Bank CIMB Niaga | `e_rate` (OCTO digital) | 15 | `CNY` | 2m (15m off-hours) |
| `ocbc` | Bank OCBC Indonesia | `tt_counter` (+ `bank_notes`) | 11 | `CNH` | 2m (15m off-hours) |

Currency aliases resolve automatically per bank (`RMB` and `CNY` → `CNH` for `bca`/`ocbc`; `RMB` and `CNH` → `CNY` for `cimb`).

> **Note on WAF-blocked banks:** During empirical HTTP probes, Mandiri, BRI, Permata, Danamon, Maybank, Panin, and Mega returned HTTP `403`, BNI/BSI/BTN returned Incapsula bot challenges, and Bank Indonesia timed out (>35s). This project **never bypasses WAFs or CAPTCHAs** and only integrates banks whose official public endpoints return clean HTTP `200` data.

---

## Features

- **Real-time multi-bank tracking** with per-bank SQLite Durable Object pollers (`BcaPollerDO` keyed via `getByName(bankCode)`) and WIB market-hours scheduling (Mon–Fri `08:00–17:59 WIB`).
- **Cross-bank comparison (`GET /v1/compare/:currency`):** Side-by-side buy/sell/spread across all active banks with `best_sell` (lowest sell), `best_buy` (highest buy), and `sell_spread_across_banks`.
- **Public API keys & tiered rate limiting:** Optional `X-API-Key` (`kk_live_...`, stored as SHA-256 hash only in D1). Anonymous requests default to **60 req/min per IP** with `X-RateLimit-*` response headers and `429` JSON errors.
- **Server-side alerts engine:** Target-price alert rules evaluated on changed scrapes plus scraper-health failure alerts (transition to `failing` at 3 consecutive failures), delivered via **Telegram Bot API** and/or **Discord Webhooks** with cooldown deduplication.
- **Public status page (`/status` & `/status.json`):** Real-time per-bank health, 24-hour uptime percentage, active polling intervals, and recent `scrape_runs`.
- **Deduplicated historical snapshots & anomaly guards:** SHA-256 payload hashing, per-row D1 diff upserts, Zod v4 validation, wide-spread rejection (`>= 25%`), and single-tick jump guards (`> 10%`).
- **Edge caching & ETags:** `Cache-Control: public, max-age=5, stale-while-revalidate=15` on live rate & compare endpoints with `If-None-Match` → `304 Not Modified`.
- **Zero-build dashboard at `/`:** Fintech dark/light UI with bank selector strip, cross-bank comparison card, pinned currency hero card, myBCA offset estimator, local browser target alerts, inline SVG history chart (`24h | 7d | 30d`), bidirectional converter, sortable currency board, and **10s live auto-refresh**.

---

## API Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :---: | :--- |
| `GET` | `/health` | Public | Worker, D1, and per-bank freshness/poller status |
| `GET` | `/status` | Public | HTML service status dashboard |
| `GET` | `/status.json` | Public | Machine-readable 24h uptime & recent `scrape_runs` |
| `GET` | `/v1/banks` | Rate-limited | Supported banks, currencies, and last update timestamps |
| `GET` | `/v1/rates` | Rate-limited | List current rates (filters: `bank`, `currency`, `type`) |
| `GET` | `/v1/rates/:bank/:currency` | Rate-limited | All tiers + spread; optional `offset_idr` (`-500..500`) |
| `GET` | `/v1/rates/:bank/:currency/history` | Rate-limited | Historical snapshots (`type`, `range=24h\|7d\|30d\|90d`, `limit=1..1000`) |
| `GET` | `/v1/compare/:currency` | Rate-limited | Compare across all enabled banks (`type=best\|e_rate\|tt_counter\|bank_notes`) |
| `GET` | `/v1/convert` | Rate-limited | Convert `IDR <-> FX` or `FX <-> FX` cross via IDR |
| `GET` | `/openapi.json` | Public | OpenAPI 3.1.0 specification |
| `GET` | `/docs` | Public | Standalone API docs & try-it explorer |
| `POST` | `/internal/ingest` | Bearer `INGEST_SECRET` | Protected fallback ingest endpoint |
| `GET/POST/DELETE` | `/internal/api-keys` | Bearer `ADMIN_API_KEY` | Create (plaintext shown once), list, and disable public API keys |
| `GET/POST/PATCH/DELETE` | `/internal/alerts` | Bearer `ADMIN_API_KEY` | Manage server-side Telegram/Discord alert rules (`?include_events=true`) |
| `POST` | `/internal/alerts/test` | Bearer `ADMIN_API_KEY` | Send a test Telegram or Discord alert notification |

### Examples

**curl:**

```bash
# Compare RMB across BCA, CIMB Niaga, and OCBC
curl -s "https://api.cekkurs.my.id/v1/compare/RMB"

# BCA RMB alias -> CNH with myBCA -9 IDR offset
curl -s "https://api.cekkurs.my.id/v1/rates/bca/RMB?offset_idr=-9"

# CIMB Niaga CNH alias -> CNY
curl -s "https://api.cekkurs.my.id/v1/rates/cimb/CNH"

# Convert 10,000,000 IDR to CNH with -9 IDR offset
curl -s "https://api.cekkurs.my.id/v1/convert?bank=bca&from=IDR&to=CNH&amount=10000000&type=e_rate&offset_idr=-9"

# Pass an optional API key for higher rate limits
curl -i -H "X-API-Key: kk_live_your_key" "https://api.cekkurs.my.id/v1/rates?bank=bca&type=e_rate"
```

**JavaScript / TypeScript:**

```ts
const res = await fetch("https://api.cekkurs.my.id/v1/compare/RMB");
const { data, meta } = await res.json();
console.log("Best sell bank:", data.best_sell);
console.log("Max savings/unit (IDR):", data.sell_spread_across_banks);
console.log("Fetched at:", meta.fetched_at);
```

**Python:**

```python
import urllib.request
import json

url = "https://api.cekkurs.my.id/v1/convert?bank=bca&from=IDR&to=CNH&amount=10000000&type=e_rate&offset_idr=-9"
with urllib.request.urlopen(url) as resp:
    payload = json.load(resp)

print("Rate used:", payload["data"]["rate_used"])
print("Estimated CNH:", payload["data"]["result"])
```

---

## Optional Cloudflare Secrets (Admin API Keys & Server Alerts)

Set secrets directly via Wrangler (never commit secrets to Git):

```bash
# Admin bearer token for /internal/api-keys and /internal/alerts (falls back to INGEST_SECRET if unset)
npx wrangler secret put ADMIN_API_KEY

# Optional Telegram Bot notifications
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID

# Optional Discord Webhook notifications
npx wrangler secret put DISCORD_WEBHOOK_URL

# Fallback ingest endpoint token
npx wrangler secret put INGEST_SECRET
```

---

## Local Development & Testing

```bash
npm ci
npx wrangler types
npm run db:migrate:local
npm run typecheck
npm test
npm run dev
```

> On Windows PowerShell, if execution policy blocks `npm`/`npx` shims, run `npm.cmd` and `npx.cmd`.

---

## Deployment

Production deploys automatically on pushes to `main` via **Cloudflare Workers Builds** (zero GitHub Actions minutes required). Manual deployment also works via:

```bash
npm run db:migrate:remote
npm run deploy
```

`.github/workflows/ingest-fallback.yml` is retained strictly as a manual `workflow_dispatch` fallback pointing to `https://api.cekkurs.my.id/internal/ingest`.

---

## Adding a New Bank Adapter

1. Create `src/adapters/<bank>/parser.ts` and `index.ts` implementing `BankAdapter` from `src/adapters/types.ts`.
2. Add validation rules in `src/adapters/validator.ts` (`getBankValidationOptions`).
3. Register the adapter instance in `src/adapters/registry.ts` and aliases in `src/api/aliases.ts`.
4. Add a polling schedule in `src/ingest/poller-do.ts` (`getBankPollSchedule`).
5. Seed the bank row in a new D1 migration under `migrations/`.
6. Add a captured fixture under `test/fixtures/` and unit tests under `test/`.
