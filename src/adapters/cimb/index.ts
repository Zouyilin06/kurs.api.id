import type { BankAdapter, NormalizedRate, ScrapeResult } from "../types";
import { isWafChallengeHtml } from "../bca/parser";
import { computePayloadHash, getBankValidationOptions, validateRates } from "../validator";
import { parseCimbHtmlStreamWithMeta } from "./parser";

export const DEFAULT_CIMB_KURS_URL = "https://www.cimbniaga.co.id/id/personal/treasury/kurs-valas";
export const DEFAULT_CIMB_FETCH_URL =
  "https://www.cimbniaga.co.id/content/cimb/id/personal/treasury/kurs-valas/jcr:content/responsivegrid/kurs_copy_copy_copy.get-content";
const FETCH_TIMEOUT_MS = 8_000;

export interface CimbAdapterOptions {
  sourceUrl?: string;
  fetchUrl?: string;
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

export class CimbAdapter implements BankAdapter {
  readonly code = "cimb";
  readonly name = "Bank CIMB Niaga";
  readonly sourceUrl: string;
  readonly fetchUrl: string;

  constructor(options?: CimbAdapterOptions) {
    this.sourceUrl = options?.sourceUrl ?? DEFAULT_CIMB_KURS_URL;
    this.fetchUrl = options?.fetchUrl ?? DEFAULT_CIMB_FETCH_URL;
  }

  async fetchAndParse(previousRates?: NormalizedRate[]): Promise<ScrapeResult> {
    const fetchedAt = new Date().toISOString();

    let response: Response;
    try {
      response = await fetch(this.fetchUrl, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
          "Cache-Control": "no-cache",
          "User-Agent":
            "Mozilla/5.0 (compatible; cekkurs-my-id/0.5; +https://cekkurs.my.id)",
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
      parsed = await parseCimbHtmlStreamWithMeta(response);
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

    if (parsed.rates.length === 0) {
      return {
        ok: false,
        bankCode: this.code,
        reason: "parse_error",
        httpStatus: response.status,
        message: "No rate rows extracted from CIMB HTML response",
        fetchedAt,
      };
    }

    const validated = validateRates(
      parsed.rates,
      previousRates,
      getBankValidationOptions("cimb"),
    );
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
