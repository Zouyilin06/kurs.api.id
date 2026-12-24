export type RateType = "e_rate" | "tt_counter" | "bank_notes";

export interface NormalizedRate {
  currency: string;
  rateType: RateType;
  buy: number | null;
  sell: number | null;
}

export type ScrapeFailureReason =
  | "blocked_403"
  | "http_error"
  | "timeout"
  | "parse_error"
  | "validation_error"
  | "anomaly_rejected";

export interface ScrapeSuccess {
  ok: true;
  bankCode: string;
  sourceUpdatedAt: string | null;
  fetchedAt: string;
  payloadHash: string;
  rates: NormalizedRate[];
  warnings: string[];
}

export interface ScrapeFailure {
  ok: false;
  bankCode: string;
  reason: ScrapeFailureReason;
  httpStatus: number | null;
  message: string;
  fetchedAt: string;
}

export type ScrapeResult = ScrapeSuccess | ScrapeFailure;

export interface BankAdapter {
  readonly code: string;
  readonly name: string;
  readonly sourceUrl: string;
  fetchAndParse(previousRates?: NormalizedRate[]): Promise<ScrapeResult>;
}
