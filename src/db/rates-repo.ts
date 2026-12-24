import type { RateType, ScrapeFailure, ScrapeSuccess } from "../adapters/types";

export type TriggerSource = "cf_cron" | "gha_ingest" | "manual";

export interface BankRow {
  code: string;
  name: string;
  source_url: string;
  enabled: number;
  health: string;
  last_checked_at: string | null;
  last_ok_at: string | null;
  last_changed_at: string | null;
  last_payload_hash: string | null;
  last_source_updated_at: string | null;
  consecutive_failures: number;
  last_error: string | null;
}

export interface CurrentRateRow {
  bank_code: string;
  currency: string;
  rate_type: RateType;
  buy: number | null;
  sell: number | null;
  source_updated_at: string | null;
  fetched_at: string;
}

export interface RateSnapshotRow {
  id: number;
  bank_code: string;
  currency: string;
  rate_type: RateType;
  buy: number | null;
  sell: number | null;
  source_updated_at: string | null;
  recorded_at: string;
}

export interface ScrapeRunRow {
  id: number;
  bank_code: string;
  trigger_source: TriggerSource;
  started_at: string;
  finished_at: string;
  status: string;
  http_status: number | null;
  rates_count: number;
  payload_hash: string | null;
  error_reason: string | null;
  error_message: string | null;
}

const SCRAPE_RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function getRetentionCutoffIso(referenceIso: string): string {
  const refMs = Date.parse(referenceIso);
  const baseMs = Number.isFinite(refMs) ? refMs : Date.now();
  return new Date(baseMs - SCRAPE_RUN_RETENTION_MS).toISOString();
}

export async function getBankStatus(db: D1Database, bankCode: string): Promise<BankRow | null> {
  const row = await db
    .prepare(
      `SELECT code, name, source_url, enabled, health, last_checked_at, last_ok_at,
              last_changed_at, last_payload_hash, last_source_updated_at,
              consecutive_failures, last_error
       FROM banks
       WHERE code = ?`,
    )
    .bind(bankCode)
    .first<BankRow>();
  return row ?? null;
}

export async function listBanks(db: D1Database): Promise<BankRow[]> {
  const { results } = await db
    .prepare(
      `SELECT code, name, source_url, enabled, health, last_checked_at, last_ok_at,
              last_changed_at, last_payload_hash, last_source_updated_at,
              consecutive_failures, last_error
       FROM banks
       ORDER BY code ASC`,
    )
    .all<BankRow>();
  return results;
}

export async function getCurrentRates(
  db: D1Database,
  filters: { bankCode?: string; currency?: string; rateType?: RateType },
): Promise<CurrentRateRow[]> {
  const clauses: string[] = [];
  const binds: Array<string> = [];

  if (filters.bankCode) {
    clauses.push("bank_code = ?");
    binds.push(filters.bankCode);
  }
  if (filters.currency) {
    clauses.push("currency = ?");
    binds.push(filters.currency);
  }
  if (filters.rateType) {
    clauses.push("rate_type = ?");
    binds.push(filters.rateType);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `SELECT bank_code, currency, rate_type, buy, sell, source_updated_at, fetched_at
               FROM current_rates
               ${whereSql}
               ORDER BY bank_code ASC, currency ASC, rate_type ASC`;

  const stmt = binds.length > 0 ? db.prepare(sql).bind(...binds) : db.prepare(sql);
  const { results } = await stmt.all<CurrentRateRow>();
  return results;
}

export async function getRateHistory(
  db: D1Database,
  params: {
    bankCode: string;
    currency: string;
    rateType: RateType;
    sinceIso: string;
    limit: number;
  },
): Promise<RateSnapshotRow[]> {
  const safeLimit = Math.max(1, Math.min(1000, Math.trunc(params.limit)));
  const { results } = await db
    .prepare(
      `SELECT id, bank_code, currency, rate_type, buy, sell, source_updated_at, recorded_at
       FROM rate_snapshots
       WHERE bank_code = ?
         AND currency = ?
         AND rate_type = ?
         AND recorded_at >= ?
       ORDER BY recorded_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(params.bankCode, params.currency, params.rateType, params.sinceIso, safeLimit)
    .all<RateSnapshotRow>();
  return results;
}

export async function listBankCurrencies(db: D1Database, bankCode: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT currency
       FROM current_rates
       WHERE bank_code = ?
       ORDER BY currency ASC`,
    )
    .bind(bankCode)
    .all<{ currency: string }>();
  return results.map((r) => r.currency);
}

export async function recordSuccessfulScrape(
  db: D1Database,
  result: ScrapeSuccess,
  triggerSource: TriggerSource,
): Promise<{ status: "changed" | "unchanged"; writtenSnapshots: number }> {
  const bank = await getBankStatus(db, result.bankCode);
  const isChanged = !bank || bank.last_payload_hash !== result.payloadHash;
  const finishedAt = new Date().toISOString();
  const status: "changed" | "unchanged" = isChanged ? "changed" : "unchanged";
  const lastChangedAt = isChanged ? result.fetchedAt : (bank?.last_changed_at ?? result.fetchedAt);
  const cutoffIso = getRetentionCutoffIso(finishedAt);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE banks
         SET health = 'healthy',
             last_checked_at = ?,
             last_ok_at = ?,
             last_changed_at = ?,
             last_payload_hash = ?,
             last_source_updated_at = ?,
             consecutive_failures = 0,
             last_error = NULL
         WHERE code = ?`,
      )
      .bind(
        result.fetchedAt,
        result.fetchedAt,
        lastChangedAt,
        result.payloadHash,
        result.sourceUpdatedAt,
        result.bankCode,
      ),
  ];

  if (isChanged) {
    const upsertRateStmt = db.prepare(
      `INSERT INTO current_rates (bank_code, currency, rate_type, buy, sell, source_updated_at, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bank_code, currency, rate_type) DO UPDATE SET
         buy = excluded.buy,
         sell = excluded.sell,
         source_updated_at = excluded.source_updated_at,
         fetched_at = excluded.fetched_at`,
    );
    const insertSnapshotStmt = db.prepare(
      `INSERT INTO rate_snapshots (bank_code, currency, rate_type, buy, sell, source_updated_at, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const rate of result.rates) {
      stmts.push(
        upsertRateStmt.bind(
          result.bankCode,
          rate.currency,
          rate.rateType,
          rate.buy,
          rate.sell,
          result.sourceUpdatedAt,
          result.fetchedAt,
        ),
      );
      stmts.push(
        insertSnapshotStmt.bind(
          result.bankCode,
          rate.currency,
          rate.rateType,
          rate.buy,
          rate.sell,
          result.sourceUpdatedAt,
          result.fetchedAt,
        ),
      );
    }
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO scrape_runs (
           bank_code, trigger_source, started_at, finished_at, status,
           http_status, rates_count, payload_hash, error_reason, error_message
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .bind(
        result.bankCode,
        triggerSource,
        result.fetchedAt,
        finishedAt,
        status,
        200,
        result.rates.length,
        result.payloadHash,
      ),
  );

  stmts.push(
    db.prepare(`DELETE FROM scrape_runs WHERE started_at < ?`).bind(cutoffIso),
  );

  await db.batch(stmts);

  return {
    status,
    writtenSnapshots: isChanged ? result.rates.length : 0,
  };
}

export async function recordFailedScrape(
  db: D1Database,
  failure: ScrapeFailure,
  triggerSource: TriggerSource,
): Promise<{ consecutiveFailures: number; health: "degraded" | "failing" }> {
  const bank = await getBankStatus(db, failure.bankCode);
  const consecutiveFailures = (bank?.consecutive_failures ?? 0) + 1;
  const health: "degraded" | "failing" = consecutiveFailures >= 3 ? "failing" : "degraded";
  const finishedAt = new Date().toISOString();
  const truncatedMessage = failure.message.slice(0, 500);
  const lastError = `${failure.reason}: ${truncatedMessage}`.slice(0, 500);
  const cutoffIso = getRetentionCutoffIso(finishedAt);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE banks
         SET health = ?,
             last_checked_at = ?,
             consecutive_failures = ?,
             last_error = ?
         WHERE code = ?`,
      )
      .bind(health, failure.fetchedAt, consecutiveFailures, lastError, failure.bankCode),
    db
      .prepare(
        `INSERT INTO scrape_runs (
           bank_code, trigger_source, started_at, finished_at, status,
           http_status, rates_count, payload_hash, error_reason, error_message
         )
         VALUES (?, ?, ?, ?, 'error', ?, 0, NULL, ?, ?)`,
      )
      .bind(
        failure.bankCode,
        triggerSource,
        failure.fetchedAt,
        finishedAt,
        failure.httpStatus,
        failure.reason,
        truncatedMessage,
      ),
    db.prepare(`DELETE FROM scrape_runs WHERE started_at < ?`).bind(cutoffIso),
  ];

  await db.batch(stmts);

  return { consecutiveFailures, health };
}
