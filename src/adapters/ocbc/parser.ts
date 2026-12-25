import { z } from "zod";
import type { NormalizedRate } from "../types";

export interface ParsedOcbcRates {
  sourceUpdatedAt: string | null;
  rates: NormalizedRate[];
  warnings: string[];
}

export interface ParsedOcbcRatesWithMeta extends ParsedOcbcRates {
  pageTitle: string;
  textSample: string;
}

const OcbcRawRowSchema = z.object({
  CurrencyCode: z.string(),
  TTBuyingRate: z.number().finite().nullable().optional(),
  TTSellingRate: z.number().finite().nullable().optional(),
  BNBuyingRate: z.number().finite().nullable().optional(),
  BNSellingRate: z.number().finite().nullable().optional(),
  LastUpdate: z.string().nullable().optional(),
});

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      return Number.isFinite(codePoint) && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const codePoint = Number.parseInt(dec, 10);
      return Number.isFinite(codePoint) && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : "";
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

export function parseOcbcTimestamp(raw: string): string | null {
  const cleaned = decodeHtmlEntities(raw).trim();
  if (!cleaned) return null;

  const localMatch = cleaned.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/,
  );
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const second = Number(localMatch[6]);

    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59 ||
      second < 0 ||
      second > 59
    ) {
      return null;
    }

    const localCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      localCheck.getUTCFullYear() !== year ||
      localCheck.getUTCMonth() !== month - 1 ||
      localCheck.getUTCDate() !== day
    ) {
      return null;
    }

    // Convert WIB (UTC+07:00) to UTC
    const utcDate = new Date(Date.UTC(year, month - 1, day, hour - 7, minute, second));
    if (!Number.isFinite(utcDate.getTime())) return null;
    return utcDate.toISOString();
  }

  if (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(
      cleaned,
    )
  ) {
    const direct = new Date(cleaned);
    if (!Number.isFinite(direct.getTime())) return null;
    return direct.toISOString();
  }

  return null;
}

function toPositiveRate(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value;
}

function extractDataArrayFromHtml(html: string): string | null {
  const match = html.match(/\bdata-array\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (!match) return null;
  return match[1] ?? match[2] ?? null;
}

function parseOcbcDataArray(raw: string | null): ParsedOcbcRates {
  const rates: NormalizedRate[] = [];
  const warnings: string[] = [];
  let sourceUpdatedAt: string | null = null;

  if (!raw) {
    return { sourceUpdatedAt, rates, warnings };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decodeHtmlEntities(raw));
  } catch {
    return { sourceUpdatedAt, rates, warnings };
  }
  if (!Array.isArray(parsedJson)) {
    return { sourceUpdatedAt, rates, warnings };
  }

  const seenKeys = new Set<string>();
  let latestTimestampMs = -Infinity;

  for (const item of parsedJson) {
    const rowResult = OcbcRawRowSchema.safeParse(item);
    if (!rowResult.success) continue;
    const row = rowResult.data;

    if (row.LastUpdate) {
      const iso = parseOcbcTimestamp(row.LastUpdate);
      if (iso) {
        const ms = Date.parse(iso);
        if (Number.isFinite(ms) && ms > latestTimestampMs) {
          latestTimestampMs = ms;
          sourceUpdatedAt = iso;
        }
      }
    }

    const currency = row.CurrencyCode.trim().toUpperCase();
    if (currency === "IDR" || !/^[A-Z]{3}$/.test(currency)) {
      continue;
    }

    const ttBuy = toPositiveRate(row.TTBuyingRate);
    const ttSell = toPositiveRate(row.TTSellingRate);
    if (ttBuy !== null || ttSell !== null) {
      const key = `${currency}:tt_counter`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        rates.push({ currency, rateType: "tt_counter", buy: ttBuy, sell: ttSell });
      }
    }

    const bnBuy = toPositiveRate(row.BNBuyingRate);
    const bnSell = toPositiveRate(row.BNSellingRate);
    if (bnBuy !== null || bnSell !== null) {
      const key = `${currency}:bank_notes`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        rates.push({ currency, rateType: "bank_notes", buy: bnBuy, sell: bnSell });
      }
    }
  }

  return { sourceUpdatedAt, rates, warnings };
}

export async function parseOcbcHtmlStreamWithMeta(
  response: Response,
): Promise<ParsedOcbcRatesWithMeta> {
  let dataArrayRaw: string | null = null;
  let pageTitle = "";
  let textSample = "";

  const rewriter = new HTMLRewriter()
    .on("title", {
      text(chunk) {
        if (pageTitle.length < 512) {
          pageTitle += chunk.text;
        }
      },
    })
    .on("h1, div.cf-error-details, div#challenge-running, div.cf-chl-bypass, script#challenge-platform", {
      text(chunk) {
        if (textSample.length < 1024) {
          textSample += chunk.text;
        }
      },
    })
    .on("[data-array]", {
      element(el) {
        if (dataArrayRaw) return;
        const value = el.getAttribute("data-array");
        if (value !== null) {
          dataArrayRaw = value;
        }
      },
    });

  // Drive streaming transform without buffering the whole HTML response in memory
  const transformed = rewriter.transform(response);
  if (transformed.body) {
    await transformed.body.pipeTo(new WritableStream());
  } else {
    await transformed.arrayBuffer();
  }

  const parsed = parseOcbcDataArray(dataArrayRaw);
  return {
    ...parsed,
    pageTitle: decodeHtmlEntities(pageTitle).trim(),
    textSample: decodeHtmlEntities(textSample).replace(/\s+/g, " ").trim(),
  };
}

export function parseOcbcHtmlString(html: string): ParsedOcbcRates {
  return parseOcbcDataArray(extractDataArrayFromHtml(html));
}
