import { z } from "zod";
import {
  computePayloadHash,
  getBankValidationOptions,
  NormalizedRateSchema,
  validateRates,
} from "../adapters/validator";
import { getAdapter } from "../adapters/registry";
import type { NormalizedRate, ScrapeFailure, ScrapeSuccess } from "../adapters/types";
import { evaluateRateAlerts, notifyScraperHealthAlert } from "../alerts/evaluator";
import type { AlertEnv } from "../alerts/notifiers";
import {
  getBankStatus,
  getCurrentRates,
  recordFailedScrape,
  recordSuccessfulScrape,
  type RecordSuccessOptions,
  type TriggerSource,
} from "../db/rates-repo";

const ExternalIngestPayloadSchema = z.object({
  bankCode: z.string().regex(/^[a-z0-9_-]{2,20}$/),
  sourceUpdatedAt: z.string().datetime({ offset: true }).nullable().optional(),
  fetchedAt: z.string().datetime({ offset: true }).optional(),
  rates: z.array(NormalizedRateSchema).min(1),
  warnings: z.array(z.string()).optional(),
});

export type RunBankIngestResult =
  | {
      ok: true;
      bankCode: string;
      status: "changed" | "unchanged";
      writtenRates: number;
      writtenSnapshots: number;
      loggedRun: boolean;
      persistedDb: boolean;
      payloadHash: string;
      ratesCount: number;
      sourceUpdatedAt: string | null;
      warnings: string[];
    }
  | {
      ok: false;
      bankCode: string;
      reason: string;
      message: string;
      consecutiveFailures?: number;
      health?: "degraded" | "failing";
    };

export type ExternalIngestResult =
  | {
      ok: true;
      httpStatus: 200;
      bankCode: string;
      status: "changed" | "unchanged";
      writtenSnapshots: number;
      payloadHash: string;
      ratesCount: number;
      sourceUpdatedAt: string | null;
      warnings: string[];
    }
  | {
      ok: false;
      httpStatus: 400 | 404 | 422;
      code: string;
      message: string;
    };

function toNormalizedRates(
  rows: Awaited<ReturnType<typeof getCurrentRates>>,
): NormalizedRate[] {
  return rows.map((r) => ({
    currency: r.currency,
    rateType: r.rate_type,
    buy: r.buy,
    sell: r.sell,
  }));
}

export async function runBankIngest(
  env: Env & AlertEnv,
  bankCode: string,
  triggerSource: TriggerSource,
  options?: Omit<RecordSuccessOptions, "previousRates">,
): Promise<RunBankIngestResult> {
  const normalizedBankCode = bankCode.trim().toLowerCase();
  const adapter = getAdapter(normalizedBankCode);
  if (!adapter) {
    console.error(
      JSON.stringify({
        event: "ingest_adapter_missing",
        bank_code: normalizedBankCode,
        trigger_source: triggerSource,
      }),
    );
    return {
      ok: false,
      bankCode: normalizedBankCode,
      reason: "adapter_not_found",
      message: `No adapter registered for bank "${normalizedBankCode}"`,
    };
  }

  const previousRows = await getCurrentRates(env.DB, { bankCode: normalizedBankCode });
  const previousRates = toNormalizedRates(previousRows);
  const result = await adapter.fetchAndParse(previousRates);

  if (!result.ok) {
    const failureState = await recordFailedScrape(env.DB, result, triggerSource);
    console.error(
      JSON.stringify({
        event: "ingest_failed",
        bank_code: normalizedBankCode,
        trigger_source: triggerSource,
        reason: result.reason,
        http_status: result.httpStatus,
        message: result.message,
        consecutive_failures: failureState.consecutiveFailures,
        health: failureState.health,
      }),
    );
    if (failureState.consecutiveFailures === 3) {
      await notifyScraperHealthAlert(
        env,
        normalizedBankCode,
        failureState.consecutiveFailures,
        result.message,
      ).catch((err) =>
        console.error(
          JSON.stringify({
            event: "health_alert_error",
            bank_code: normalizedBankCode,
            message: err instanceof Error ? err.message : String(err),
          }),
        ),
      );
    }
    return {
      ok: false,
      bankCode: normalizedBankCode,
      reason: result.reason,
      message: result.message,
      consecutiveFailures: failureState.consecutiveFailures,
      health: failureState.health,
    };
  }

  const persisted = await recordSuccessfulScrape(env.DB, result, triggerSource, {
    ...options,
    previousRates: previousRows,
  });

  if (persisted.status === "changed" || persisted.loggedRun) {
    console.log(
      JSON.stringify({
        event: "ingest_complete",
        bank_code: normalizedBankCode,
        trigger_source: triggerSource,
        status: persisted.status,
        rates_count: result.rates.length,
        written_rates: persisted.writtenRates,
        written_snapshots: persisted.writtenSnapshots,
        payload_hash: result.payloadHash,
        source_updated_at: result.sourceUpdatedAt,
        warnings_count: result.warnings.length,
      }),
    );
  }

  if (persisted.status === "changed") {
    await evaluateRateAlerts(env, normalizedBankCode, result.rates).catch((err) =>
      console.error(
        JSON.stringify({
          event: "alert_eval_error",
          bank_code: normalizedBankCode,
          message: err instanceof Error ? err.message : String(err),
        }),
      ),
    );
  }

  return {
    ok: true,
    bankCode: normalizedBankCode,
    status: persisted.status,
    writtenRates: persisted.writtenRates,
    writtenSnapshots: persisted.writtenSnapshots,
    loggedRun: persisted.loggedRun,
    persistedDb: persisted.persistedDb,
    payloadHash: result.payloadHash,
    ratesCount: result.rates.length,
    sourceUpdatedAt: result.sourceUpdatedAt,
    warnings: result.warnings,
  };
}

export async function ingestExternalPayload(
  env: Env & AlertEnv,
  body: unknown,
): Promise<ExternalIngestResult> {
  const parsed = ExternalIngestPayloadSchema.safeParse(body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      httpStatus: 400,
      code: "invalid_payload",
      message: firstIssue
        ? `${firstIssue.path.join(".") || "body"}: ${firstIssue.message}`
        : "Invalid ingest payload",
    };
  }

  const payload = parsed.data;
  const bank = await getBankStatus(env.DB, payload.bankCode);
  if (!bank) {
    return {
      ok: false,
      httpStatus: 404,
      code: "unknown_bank",
      message: `Unknown bank "${payload.bankCode}"`,
    };
  }

  const fetchedAt = payload.fetchedAt ?? new Date().toISOString();
  const previousRows = await getCurrentRates(env.DB, { bankCode: payload.bankCode });
  const previousRates = toNormalizedRates(previousRows);
  const validated = validateRates(
    payload.rates,
    previousRates,
    getBankValidationOptions(payload.bankCode),
  );

  if (!validated.ok) {
    const failure: ScrapeFailure = {
      ok: false,
      bankCode: payload.bankCode,
      reason: validated.reason,
      httpStatus: 200,
      message: validated.message,
      fetchedAt,
    };
    const failureState = await recordFailedScrape(env.DB, failure, "gha_ingest");
    console.error(
      JSON.stringify({
        event: "external_ingest_rejected",
        bank_code: payload.bankCode,
        reason: validated.reason,
        message: validated.message,
        consecutive_failures: failureState.consecutiveFailures,
        health: failureState.health,
      }),
    );
    return {
      ok: false,
      httpStatus: validated.reason === "anomaly_rejected" ? 422 : 400,
      code: validated.reason,
      message: validated.message,
    };
  }

  const payloadHash = await computePayloadHash(validated.rates);
  const success: ScrapeSuccess = {
    ok: true,
    bankCode: payload.bankCode,
    sourceUpdatedAt: payload.sourceUpdatedAt ?? null,
    fetchedAt,
    payloadHash,
    rates: validated.rates,
    warnings: [...(payload.warnings ?? []), ...validated.warnings],
  };

  const persisted = await recordSuccessfulScrape(env.DB, success, "gha_ingest");
  console.log(
    JSON.stringify({
      event: "external_ingest_complete",
      bank_code: payload.bankCode,
      status: persisted.status,
      rates_count: success.rates.length,
      written_snapshots: persisted.writtenSnapshots,
      payload_hash: payloadHash,
      source_updated_at: success.sourceUpdatedAt,
    }),
  );

  if (persisted.status === "changed") {
    await evaluateRateAlerts(env, payload.bankCode, success.rates).catch((err) =>
      console.error(
        JSON.stringify({
          event: "alert_eval_error",
          bank_code: payload.bankCode,
          message: err instanceof Error ? err.message : String(err),
        }),
      ),
    );
  }

  return {
    ok: true,
    httpStatus: 200,
    bankCode: payload.bankCode,
    status: persisted.status,
    writtenSnapshots: persisted.writtenSnapshots,
    payloadHash,
    ratesCount: success.rates.length,
    sourceUpdatedAt: success.sourceUpdatedAt,
    warnings: success.warnings,
  };
}
