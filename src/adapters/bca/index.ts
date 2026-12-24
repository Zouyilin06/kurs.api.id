import type { BankAdapter, NormalizedRate, ScrapeResult } from "../types";
import { isWafChallengeHtml, parseBcaHtmlStreamWithMeta } from "./parser";
import { computePayloadHash, validateRates } from "./validator";

export const DEFAULT_BCA_KURS_URL = "https://www.bca.co.id/en/informasi/kurs";
const FETCH_TIMEOUT_MS = 10_000;

export interface BcaAdapterOptions {
  sourceUrl?: string;
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

export class BcaAdapter implements BankAdapter {
  readonly code = "bca";
  readonly name = "Bank Central Asia";
  readonly sourceUrl: string;

  constructor(options?: BcaAdapterOptions) {
    this.sourceUrl = options?.sourceUrl ?? DEFAULT_BCA_KURS_URL;
  }

  async fetchAndParse(previousRates?: NormalizedRate[]): Promise<ScrapeResult> {
    const fetchedAt = new Date().toISOString();

    let response: Response;
    try {
      response = await fetch(this.sourceUrl, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
          "Cache-Control": "no-cache",
          "User-Agent":
            "Mozilla/5.0 (compatible; kurs-api-id/0.1; +https://kurs-api-id.wilsondharmazou.workers.dev)",
        },
      });
    } catch (err) {
      return {
        ok: false,
        bankCode: this.code,
        reason: isTimeoutError(err) ? "timeout" : "http_error",
        httpStatus: null,
        message: err instanceof Error ? err.message : String(err),
        fetchedAt,
      };
    }

    if (response.status === 403 || response.status === 429) {
      return {
        ok: false,
        bankCode: this.code,
        reason: "blocked_403",
        httpStatus: response.status,
        message: `Blocked by upstream with HTTP ${response.status}`,
        fetchedAt,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        bankCode: this.code,
        reason: "http_error",
        httpStatus: response.status,
        message: `Upstream returned HTTP ${response.status}`,
        fetchedAt,
      };
    }

    let parsed;
    try {
      parsed = await parseBcaHtmlStreamWithMeta(response);
    } catch (err) {
      return {
        ok: false,
        bankCode: this.code,
        reason: "parse_error",
        httpStatus: response.status,
        message: err instanceof Error ? err.message : String(err),
        fetchedAt,
      };
    }

    if (parsed.rates.length === 0) {
      if (isWafChallengeHtml(parsed.pageTitle) || isWafChallengeHtml(parsed.textSample)) {
        return {
          ok: false,
          bankCode: this.code,
          reason: "blocked_403",
          httpStatus: response.status,
          message: `WAF or bot challenge detected (title="${parsed.pageTitle.slice(0, 120)}")`,
          fetchedAt,
        };
      }
      return {
        ok: false,
        bankCode: this.code,
        reason: "parse_error",
        httpStatus: response.status,
        message: "No rate rows extracted from BCA HTML response",
        fetchedAt,
      };
    }

    const validated = validateRates(parsed.rates, previousRates);
    if (!validated.ok) {
      return {
        ok: false,
        bankCode: this.code,
        reason: validated.reason,
        httpStatus: response.status,
        message: validated.message,
        fetchedAt,
      };
    }

    const payloadHash = await computePayloadHash(validated.rates);
    return {
      ok: true,
      bankCode: this.code,
      sourceUpdatedAt: parsed.sourceUpdatedAt,
      fetchedAt,
      payloadHash,
      rates: validated.rates,
      warnings: [...parsed.warnings, ...validated.warnings],
    };
  }
}
