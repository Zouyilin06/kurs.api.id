import type { NormalizedRate } from "../types";
import { parseNumberLocale } from "../bca/parser";

export interface ParsedCimbRates {
  sourceUpdatedAt: string | null;
  rates: NormalizedRate[];
  warnings: string[];
}

export interface ParsedCimbRatesWithMeta extends ParsedCimbRates {
  pageTitle: string;
  textSample: string;
}

const CIMB_TIMESTAMP_REGEX =
  /Indicative rate\s+(\d{1,2})\/(\d{1,2})\/(\d{4}),\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/i;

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
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function stripHtmlText(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function getAttr(tagAttrs: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = tagAttrs.match(regex);
  if (!match) return null;
  const val = match[1] ?? match[2] ?? match[3] ?? null;
  return val !== null ? decodeHtmlEntities(val) : null;
}

export function parseCimbTimestamp(raw: string): string | null {
  const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;

  const match = cleaned.match(CIMB_TIMESTAMP_REGEX);
  if (!match) return null;

  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? "0");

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

function appendRow(
  rates: NormalizedRate[],
  seenCurrencies: Set<string>,
  currencyRaw: string,
  buyRaw: string,
  sellRaw: string,
): void {
  const currency = currencyRaw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return;
  if (seenCurrencies.has(currency)) return;

  const buy = parseNumberLocale(buyRaw);
  const sell = parseNumberLocale(sellRaw);
  if (buy === null && sell === null) return;

  seenCurrencies.add(currency);
  rates.push({ currency, rateType: "e_rate", buy, sell });
}

export async function parseCimbHtmlStreamWithMeta(
  response: Response,
): Promise<ParsedCimbRatesWithMeta> {
  const rates: NormalizedRate[] = [];
  const warnings: string[] = [];
  const seenCurrencies = new Set<string>();

  let pageTitle = "";
  let textSample = "";
  let smallText = "";
  let currentRow: { currency: string; buy: string; sell: string } | null = null;
  let currentCell: "currency" | "buy" | "sell" | null = null;

  const finalizeRow = (): void => {
    if (!currentRow) return;
    const row = currentRow;
    currentRow = null;
    currentCell = null;
    appendRow(rates, seenCurrencies, row.currency, row.buy, row.sell);
  };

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
    .on("table.cimb-table tbody tr", {
      element(el) {
        currentRow = { currency: "", buy: "", sell: "" };
        currentCell = null;
        el.onEndTag(() => {
          finalizeRow();
        });
      },
    })
    .on("table.cimb-table tbody tr td", {
      element(el) {
        if (!currentRow) return;
        const className = el.getAttribute("class") ?? "";
        if (/\btd1\b/.test(className)) {
          currentCell = "currency";
        } else if (/\btd2\b/.test(className)) {
          currentCell = "buy";
        } else if (/\btd3\b/.test(className)) {
          currentCell = "sell";
        } else {
          currentCell = null;
        }
        el.onEndTag(() => {
          currentCell = null;
        });
      },
      text(chunk) {
        if (!currentRow || !currentCell) return;
        currentRow[currentCell] += chunk.text;
      },
    })
    .on("small", {
      text(chunk) {
        if (smallText.length < 2048) {
          smallText += chunk.text + (chunk.lastInTextNode ? " " : "");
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

  return {
    sourceUpdatedAt: parseCimbTimestamp(smallText),
    rates,
    warnings,
    pageTitle: decodeHtmlEntities(pageTitle).trim(),
    textSample: decodeHtmlEntities(textSample).replace(/\s+/g, " ").trim(),
  };
}

function extractCimbTimestampFromHtml(html: string): string | null {
  const smallRegex = /<small\b[^>]*>([\s\S]*?)<\/small>/gi;
  let match: RegExpExecArray | null;
  while ((match = smallRegex.exec(html)) !== null) {
    const iso = parseCimbTimestamp(stripHtmlText(match[1] ?? ""));
    if (iso) return iso;
  }
  return null;
}

export function parseCimbHtmlString(html: string): ParsedCimbRates {
  const rates: NormalizedRate[] = [];
  const warnings: string[] = [];
  const seenCurrencies = new Set<string>();

  const tableMatch = html.match(/<table\b[^>]*\bcimb-table\b[^>]*>([\s\S]*?)<\/table>/i);
  const scope = tableMatch?.[1] ?? html;
  const tbodyMatch = scope.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i);
  const body = tbodyMatch?.[1] ?? scope;

  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRegex.exec(body)) !== null) {
    const trBody = trMatch[1] ?? "";
    let currencyRaw = "";
    let buyRaw = "";
    let sellRaw = "";

    const tdRegex = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
    let tdMatch: RegExpExecArray | null;
    while ((tdMatch = tdRegex.exec(trBody)) !== null) {
      const tdAttrs = tdMatch[1] ?? "";
      const tdBody = tdMatch[2] ?? "";
      const className = getAttr(tdAttrs, "class") ?? "";
      if (/\btd1\b/.test(className)) {
        currencyRaw = stripHtmlText(tdBody);
      } else if (/\btd2\b/.test(className)) {
        buyRaw = stripHtmlText(tdBody);
      } else if (/\btd3\b/.test(className)) {
        sellRaw = stripHtmlText(tdBody);
      }
    }

    appendRow(rates, seenCurrencies, currencyRaw, buyRaw, sellRaw);
  }

  return {
    sourceUpdatedAt: extractCimbTimestampFromHtml(html),
    rates,
    warnings,
  };
}
