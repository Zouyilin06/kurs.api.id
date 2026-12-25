export const BANK_CURRENCY_ALIASES: Record<string, Record<string, string>> = {
  bca: {
    RMB: "CNH",
    CNY: "CNH",
  },
  ocbc: {
    RMB: "CNH",
    CNY: "CNH",
  },
  cimb: {
    RMB: "CNY",
    CNH: "CNY",
  },
};

export interface ResolvedCurrencyAlias {
  canonical: string;
  requested: string;
  aliased: boolean;
}

/**
 * Resolves bank-specific currency aliases (e.g., RMB/CNY -> CNH for BCA).
 * Normalizes inputs by trimming and uppercasing.
 */
export function resolveCurrencyAlias(
  bankCode: string,
  rawCurrency: string,
): ResolvedCurrencyAlias {
  const normalizedBank = bankCode.trim().toLowerCase();
  const requested = rawCurrency.trim().toUpperCase();
  const bankAliases = BANK_CURRENCY_ALIASES[normalizedBank];
  const mapped = bankAliases?.[requested];
  const canonical = mapped ?? requested;

  return {
    canonical,
    requested,
    aliased: canonical !== requested,
  };
}
