import { z } from "zod";
import type { NormalizedRate, RateType } from "./types";

export const RateTypeSchema = z.enum(["e_rate", "tt_counter", "bank_notes"]);

export const NormalizedRateSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/, "Currency must be a 3-letter uppercase ISO code"),
  rateType: RateTypeSchema,
  buy: z.number().finite().positive().nullable(),
  sell: z.number().finite().positive().nullable(),
});

const RatesArraySchema = z.array(NormalizedRateSchema).min(1, "Rates payload cannot be empty");

export interface ValidateRatesOptions {
  minDistinctCurrencies?: number;
  requiredAnchors?: readonly string[];
  primaryTier?: RateType;
  maxSpreadRatio?: number;
  maxSingleTickJumpRatio?: number;
}

const DEFAULT_MIN_DISTINCT_CURRENCIES = 10;
const DEFAULT_REQUIRED_ANCHORS: readonly string[] = ["USD", "SGD", "CNH"];
const DEFAULT_PRIMARY_TIER: RateType = "e_rate";
const DEFAULT_MAX_SPREAD_RATIO = 0.25;
const DEFAULT_MAX_SINGLE_TICK_JUMP_RATIO = 0.1;

export type ValidationResult =
  | { ok: true; rates: NormalizedRate[]; warnings: string[] }
  | { ok: false; reason: "validation_error" | "anomaly_rejected"; message: string };

export function getBankValidationOptions(bankCode: string): ValidateRatesOptions {
  switch (bankCode.trim().toLowerCase()) {
    case "bca":
      return {
        minDistinctCurrencies: 10,
        requiredAnchors: ["USD", "SGD", "CNH"],
        primaryTier: "e_rate",
      };
    case "cimb":
      return {
        minDistinctCurrencies: 10,
        requiredAnchors: ["USD", "SGD", "CNY"],
        primaryTier: "e_rate",
      };
    case "ocbc":
      return {
        minDistinctCurrencies: 8,
        requiredAnchors: ["USD", "SGD", "CNH"],
        primaryTier: "tt_counter",
      };
    default:
      return {
        minDistinctCurrencies: 5,
        requiredAnchors: ["USD"],
        primaryTier: "e_rate",
      };
  }
}

function formatHashNumber(val: number | null): string {
  return val === null ? "null" : val.toFixed(4);
}

export async function computePayloadHash(rates: NormalizedRate[]): Promise<string> {
  const sorted = [...rates].sort((a, b) => {
    if (a.currency !== b.currency) {
      return a.currency < b.currency ? -1 : 1;
    }
    if (a.rateType !== b.rateType) {
      return a.rateType < b.rateType ? -1 : 1;
    }
    return 0;
  });

  const canonical = sorted
    .map(
      (r) =>
        `${r.currency}|${r.rateType}|${formatHashNumber(r.buy)}|${formatHashNumber(r.sell)}`,
    )
    .join("\n");

  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function validateRates(
  rates: NormalizedRate[],
  previousRates?: NormalizedRate[],
  options?: ValidateRatesOptions,
): ValidationResult {
  const minDistinctCurrencies =
    options?.minDistinctCurrencies ?? DEFAULT_MIN_DISTINCT_CURRENCIES;
  const requiredAnchors = options?.requiredAnchors ?? DEFAULT_REQUIRED_ANCHORS;
  const primaryTier = options?.primaryTier ?? DEFAULT_PRIMARY_TIER;
  const maxSpreadRatio = options?.maxSpreadRatio ?? DEFAULT_MAX_SPREAD_RATIO;
  const maxSingleTickJumpRatio =
    options?.maxSingleTickJumpRatio ?? DEFAULT_MAX_SINGLE_TICK_JUMP_RATIO;

  const parsedResult = RatesArraySchema.safeParse(rates);
  if (!parsedResult.success) {
    const firstIssue = parsedResult.error.issues[0];
    return {
      ok: false,
      reason: "validation_error",
      message: firstIssue
        ? `${firstIssue.path.join(".") || "rates"}: ${firstIssue.message}`
        : "Invalid rates schema",
    };
  }

  const parsed = parsedResult.data;
  const warnings: string[] = [];
  const seenKeys = new Set<string>();
  const distinctCurrencies = new Set<string>();
  const primaryTierByCurrency = new Map<string, NormalizedRate>();

  for (const row of parsed) {
    const key = `${row.currency}:${row.rateType}`;
    if (seenKeys.has(key)) {
      return {
        ok: false,
        reason: "validation_error",
        message: `Duplicate rate entry for ${row.currency} (${row.rateType})`,
      };
    }
    seenKeys.add(key);
    distinctCurrencies.add(row.currency);

    const hasBuy = row.buy !== null;
    const hasSell = row.sell !== null;
    if (hasBuy !== hasSell) {
      return {
        ok: false,
        reason: "validation_error",
        message: `Incomplete quote for ${row.currency} (${row.rateType}): buy=${String(row.buy)}, sell=${String(row.sell)}`,
      };
    }

    if (row.buy !== null && row.sell !== null) {
      if (row.sell < row.buy) {
        return {
          ok: false,
          reason: "validation_error",
          message: `Inverted spread for ${row.currency} (${row.rateType}): buy=${row.buy} > sell=${row.sell}`,
        };
      }
      const spreadRatio = (row.sell - row.buy) / row.buy;
      if (spreadRatio >= maxSpreadRatio) {
        return {
          ok: false,
          reason: "validation_error",
          message: `Excessive spread for ${row.currency} (${row.rateType}): ${(spreadRatio * 100).toFixed(2)}% >= ${maxSpreadRatio * 100}%`,
        };
      }
    }

    if (row.rateType === primaryTier) {
      primaryTierByCurrency.set(row.currency, row);
    }
  }

  if (distinctCurrencies.size < minDistinctCurrencies) {
    return {
      ok: false,
      reason: "validation_error",
      message: `Insufficient currencies: got ${distinctCurrencies.size}, expected at least ${minDistinctCurrencies}`,
    };
  }

  for (const anchor of requiredAnchors) {
    const anchorRow = primaryTierByCurrency.get(anchor);
    if (!anchorRow || anchorRow.buy === null || anchorRow.sell === null) {
      return {
        ok: false,
        reason: "validation_error",
        message: `Missing required anchor currency ${anchor} with valid ${primaryTier} buy/sell`,
      };
    }
  }

  if (previousRates && previousRates.length > 0) {
    const prevPrimaryRates = new Map<string, NormalizedRate>();
    for (const prev of previousRates) {
      if (prev.rateType === primaryTier && prev.buy !== null && prev.sell !== null) {
        prevPrimaryRates.set(prev.currency, prev);
      }
    }

    for (const [currency, curr] of primaryTierByCurrency) {
      const prev = prevPrimaryRates.get(currency);
      if (!prev || prev.buy === null || prev.sell === null || curr.buy === null || curr.sell === null) {
        continue;
      }
      const buyJump = Math.abs(curr.buy - prev.buy) / prev.buy;
      const sellJump = Math.abs(curr.sell - prev.sell) / prev.sell;
      if (buyJump > maxSingleTickJumpRatio || sellJump > maxSingleTickJumpRatio) {
        return {
          ok: false,
          reason: "anomaly_rejected",
          message: `Anomaly jump for ${currency} ${primaryTier}: buy ${(buyJump * 100).toFixed(2)}% (${prev.buy} -> ${curr.buy}), sell ${(sellJump * 100).toFixed(2)}% (${prev.sell} -> ${curr.sell})`,
        };
      }
    }
  }

  const unquotedBankNotes = parsed
    .filter((r) => r.rateType === "bank_notes" && r.buy === null && r.sell === null)
    .map((r) => r.currency);
  if (unquotedBankNotes.length > 0) {
    warnings.push(`Unquoted bank_notes currencies: ${unquotedBankNotes.join(", ")}`);
  }

  return { ok: true, rates: parsed, warnings };
}
