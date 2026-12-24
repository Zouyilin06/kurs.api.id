import type { NormalizedRate, RateType } from "../types";

export interface ParsedBcaRates {
  sourceUpdatedAt: string | null;
  tierUpdatedAt: Partial<Record<RateType, string>>;
  rates: NormalizedRate[];
  warnings: string[];
}

export interface ParsedBcaRatesWithMeta extends ParsedBcaRates {
  pageTitle: string;
  textSample: string;
}

const RATE_TYPE_ATTR_MAP: Record<string, { rateType: RateType; side: "buy" | "sell" }> = {
  "eRate-buy": { rateType: "e_rate", side: "buy" },
  "eRate-sell": { rateType: "e_rate", side: "sell" },
  "TTCounter-buy": { rateType: "tt_counter", side: "buy" },
  "TTCounter-sell": { rateType: "tt_counter", side: "sell" },
  "BankNotes-buy": { rateType: "bank_notes", side: "buy" },
  "BankNotes-sell": { rateType: "bank_notes", side: "sell" },
};

const POSITIONAL_RATE_SLOTS: ReadonlyArray<{ rateType: RateType; side: "buy" | "sell" }> = [
  { rateType: "e_rate", side: "buy" },
  { rateType: "e_rate", side: "sell" },
  { rateType: "tt_counter", side: "buy" },
  { rateType: "tt_counter", side: "sell" },
  { rateType: "bank_notes", side: "buy" },
  { rateType: "bank_notes", side: "sell" },
];

const TIER_ORDER: ReadonlyArray<RateType> = ["e_rate", "tt_counter", "bank_notes"];

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  januari: 0,
  feb: 1,
  february: 1,
  februari: 1,
  mar: 2,
  march: 2,
  maret: 2,
  apr: 3,
  april: 3,
  may: 4,
  mei: 4,
  jun: 5,
  june: 5,
  juni: 5,
  jul: 6,
  july: 6,
  juli: 6,
  aug: 7,
  august: 7,
  agu: 7,
  ags: 7,
  agustus: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  okt: 9,
  oktober: 9,
  nov: 10,
  november: 10,
  nop: 10,
  nopember: 10,
  dec: 11,
  december: 11,
  des: 11,
  desember: 11,
};

const WAF_PATTERNS: ReadonlyArray<RegExp> = [
  /_incapsula_resource/i,
  /incapsula incident id/i,
  /visid_incap/i,
  /cf-browser-verification/i,
  /cf_chl_opt/i,
  /cf-chl-/i,
  /challenge-platform/i,
  /just a moment\.\.\./i,
  /attention required!\s*\|\s*cloudflare/i,
  /checking your browser/i,
  /verify you are human/i,
  /g-recaptcha/i,
  /hcaptcha/i,
  /access denied/i,
  /request blocked/i,
  /bot protection/i,
  /perimeterx/i,
  /datadome/i,
  /reference\s*#[0-9a-f.]+/i,
  /enable javascript and cookies/i,
];

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

export function isWafChallengeHtml(htmlOrTitle: string): boolean {
  if (!htmlOrTitle) return false;
  return WAF_PATTERNS.some((pattern) => pattern.test(htmlOrTitle));
}

export function parseNumberLocale(raw: string): number | null {
  const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, "").trim();
  if (!cleaned || /^[-–—]+$/.test(cleaned) || /^(n\/a|na|null)$/i.test(cleaned)) {
    return null;
  }

  // Keep only digits, sign, comma, and dot
  const numericOnly = cleaned.replace(/[^0-9.,-]/g, "");
  if (!numericOnly || numericOnly === "-") {
    return null;
  }

  const lastComma = numericOnly.lastIndexOf(",");
  const lastDot = numericOnly.lastIndexOf(".");
  let normalized: string;

  if (lastComma !== -1 && lastDot !== -1) {
    // Whichever separator appears last is the decimal separator
    if (lastComma > lastDot) {
      normalized = numericOnly.replace(/\./g, "").replace(",", ".");
    } else {
      normalized = numericOnly.replace(/,/g, "");
    }
  } else if (lastComma !== -1) {
    const commaCount = (numericOnly.match(/,/g) ?? []).length;
    const digitsAfter = numericOnly.length - lastComma - 1;
    // Multiple commas -> thousands separators (e.g. 1,234,567)
    // Single comma with exactly 3 trailing digits -> thousands separator (e.g. 1,234)
    // Otherwise comma is decimal separator (e.g. 2788,94 or 12,5)
    if (commaCount > 1 || digitsAfter === 3) {
      normalized = numericOnly.replace(/,/g, "");
    } else {
      normalized = numericOnly.replace(",", ".");
    }
  } else if (lastDot !== -1) {
    const dotCount = (numericOnly.match(/\./g) ?? []).length;
    if (dotCount > 1) {
      normalized = numericOnly.replace(/\./g, "");
    } else {
      normalized = numericOnly;
    }
  } else {
    normalized = numericOnly;
  }

  const value = Number(normalized);
  if (!Number.isFinite(value) || value === 0) {
    return null;
  }
  return value;
}

export function parseWibTimestamp(raw: string): string | null {
  const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;

  const match = cleaned.match(
    /(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})(?:\s*[/,\-]\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*WIB)?/i,
  );
  if (!match) return null;

  const dayStr = match[1];
  const monthStr = match[2];
  const yearStr = match[3];
  const hourStr = match[4];
  const minuteStr = match[5];
  const secondStr = match[6] ?? "0";
  if (!dayStr || !monthStr || !yearStr || !hourStr || !minuteStr) return null;

  const monthIndex = MONTH_MAP[monthStr.toLowerCase()];
  if (monthIndex === undefined) return null;

  const day = Number(dayStr);
  const year = Number(yearStr);
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const second = Number(secondStr);

  if (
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

  // Validate calendar date (rejects e.g. 31 Feb)
  const localCheck = new Date(Date.UTC(year, monthIndex, day));
  if (
    localCheck.getUTCFullYear() !== year ||
    localCheck.getUTCMonth() !== monthIndex ||
    localCheck.getUTCDate() !== day
  ) {
    return null;
  }

  // Convert WIB (UTC+07:00) to UTC
  const utcDate = new Date(Date.UTC(year, monthIndex, day, hour - 7, minute, second));
  if (!Number.isFinite(utcDate.getTime())) return null;
  return utcDate.toISOString();
}

function resolveTierFromHeader(text: string): RateType | null {
  if (/e-?\s*rate/i.test(text)) return "e_rate";
  if (/tt\s*counter/i.test(text)) return "tt_counter";
  if (/bank\s*notes/i.test(text)) return "bank_notes";
  return null;
}

interface RawCell {
  rateTypeAttr: string | null;
  isFirstColumn: boolean;
  text: string;
}

interface RowBuildResult {
  rates: NormalizedRate[];
  usedPositionalFallback: boolean;
}

function buildRatesFromRow(currencyCode: string, cells: RawCell[]): RowBuildResult {
  const tiers: Record<RateType, { buy: number | null; sell: number | null }> = {
    e_rate: { buy: null, sell: null },
    tt_counter: { buy: null, sell: null },
    bank_notes: { buy: null, sell: null },
  };

  let matchedByAttr = 0;
  for (const cell of cells) {
    if (!cell.rateTypeAttr) continue;
    const mapping = RATE_TYPE_ATTR_MAP[cell.rateTypeAttr];
    if (!mapping) continue;
    tiers[mapping.rateType][mapping.side] = parseNumberLocale(cell.text);
    matchedByAttr += 1;
  }

  let usedPositionalFallback = false;
  if (matchedByAttr === 0) {
    let rateCells = cells.filter((c) => !c.isFirstColumn);
    if (rateCells.length === cells.length && cells.length >= 7) {
      rateCells = cells.slice(1);
    }
    if (rateCells.length >= 6) {
      usedPositionalFallback = true;
      for (let i = 0; i < POSITIONAL_RATE_SLOTS.length; i += 1) {
        const slot = POSITIONAL_RATE_SLOTS[i];
        const cell = rateCells[i];
        if (slot && cell) {
          tiers[slot.rateType][slot.side] = parseNumberLocale(cell.text);
        }
      }
    }
  }

  const rates: NormalizedRate[] = TIER_ORDER.map((rateType) => ({
    currency: currencyCode,
    rateType,
    buy: tiers[rateType].buy,
    sell: tiers[rateType].sell,
  }));

  return { rates, usedPositionalFallback };
}

function pickSourceUpdatedAt(tierUpdatedAt: Partial<Record<RateType, string>>): string | null {
  return tierUpdatedAt.e_rate ?? tierUpdatedAt.tt_counter ?? tierUpdatedAt.bank_notes ?? null;
}

function extractCurrencyFromCells(codeAttr: string | null, cells: RawCell[]): string | null {
  if (codeAttr) {
    const normalized = codeAttr.trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(normalized)) return normalized;
  }
  const firstCell = cells.find((c) => c.isFirstColumn) ?? cells[0];
  if (!firstCell) return null;
  const match = firstCell.text.trim().toUpperCase().match(/\b([A-Z]{3})\b/);
  return match?.[1] ?? null;
}

export async function parseBcaHtmlStreamWithMeta(response: Response): Promise<ParsedBcaRatesWithMeta> {
  const tierUpdatedAt: Partial<Record<RateType, string>> = {};
  const rates: NormalizedRate[] = [];
  const seenCurrencies = new Set<string>();
  const positionalFallbackCurrencies: string[] = [];
  const warnings: string[] = [];

  let pageTitle = "";
  let textSample = "";
  let currentHeaderText: string | null = null;
  let currentRowCode: string | null = null;
  let currentRowCells: RawCell[] | null = null;
  let currentCell: RawCell | null = null;

  const finalizeRow = (): void => {
    if (!currentRowCells) return;
    const currency = extractCurrencyFromCells(currentRowCode, currentRowCells);
    const cells = currentRowCells;
    currentRowCode = null;
    currentRowCells = null;
    currentCell = null;

    if (!currency || seenCurrencies.has(currency)) return;
    const built = buildRatesFromRow(currency, cells);
    const hasAnyQuote = built.rates.some((r) => r.buy !== null || r.sell !== null);
    if (!hasAnyQuote) return;

    seenCurrencies.add(currency);
    rates.push(...built.rates);
    if (built.usedPositionalFallback) {
      positionalFallbackCurrencies.push(currency);
    }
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
    .on("table.m-table-kurs thead th.header-column", {
      element(el) {
        currentHeaderText = "";
        el.onEndTag(() => {
          if (currentHeaderText !== null) {
            const cleaned = decodeHtmlEntities(currentHeaderText).replace(/\s+/g, " ").trim();
            const tier = resolveTierFromHeader(cleaned);
            const iso = parseWibTimestamp(cleaned);
            if (tier && iso && !tierUpdatedAt[tier]) {
              tierUpdatedAt[tier] = iso;
            }
          }
          currentHeaderText = null;
        });
      },
      text(chunk) {
        if (currentHeaderText !== null) {
          currentHeaderText += chunk.text + (chunk.lastInTextNode ? " " : "");
        }
      },
    })
    .on("table.m-table-kurs tr.m-table-body-row", {
      element(el) {
        currentRowCode = el.getAttribute("code");
        currentRowCells = [];
        currentCell = null;
        el.onEndTag(() => {
          finalizeRow();
        });
      },
    })
    .on("table.m-table-kurs tr.m-table-body-row td", {
      element(el) {
        if (!currentRowCells) return;
        const className = el.getAttribute("class") ?? "";
        const cell: RawCell = {
          rateTypeAttr: el.getAttribute("rate-type"),
          isFirstColumn: /\bfirst-column\b/.test(className),
          text: "",
        };
        currentCell = cell;
        currentRowCells.push(cell);
        el.onEndTag(() => {
          currentCell = null;
        });
      },
      text(chunk) {
        if (currentCell) {
          currentCell.text += chunk.text;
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

  if (positionalFallbackCurrencies.length > 0) {
    warnings.push(
      `Used positional fallback for ${positionalFallbackCurrencies.length} currencies (missing rate-type attributes): ${positionalFallbackCurrencies.join(", ")}`,
    );
  }

  return {
    sourceUpdatedAt: pickSourceUpdatedAt(tierUpdatedAt),
    tierUpdatedAt,
    rates,
    warnings,
    pageTitle: decodeHtmlEntities(pageTitle).trim(),
    textSample: decodeHtmlEntities(textSample).replace(/\s+/g, " ").trim(),
  };
}

export async function parseBcaHtmlStream(response: Response): Promise<ParsedBcaRates> {
  const { sourceUpdatedAt, tierUpdatedAt, rates, warnings } =
    await parseBcaHtmlStreamWithMeta(response);
  return { sourceUpdatedAt, tierUpdatedAt, rates, warnings };
}

function getAttr(tagAttrs: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = tagAttrs.match(regex);
  if (!match) return null;
  const val = match[1] ?? match[2] ?? match[3] ?? null;
  return val !== null ? decodeHtmlEntities(val) : null;
}

export function parseBcaHtmlString(html: string): ParsedBcaRates {
  const tierUpdatedAt: Partial<Record<RateType, string>> = {};
  const rates: NormalizedRate[] = [];
  const seenCurrencies = new Set<string>();
  const positionalFallbackCurrencies: string[] = [];
  const warnings: string[] = [];

  // Narrow scope to the kurs table if present
  const tableMatch = html.match(/<table[^>]*class="[^"]*m-table-kurs[^"]*"[^>]*>([\s\S]*?)<\/table>/i);
  const scope = tableMatch?.[1] ?? html;

  // Parse per-tier timestamps from thead th.header-column
  const theadMatch = scope.match(/<thead[^>]*>([\s\S]*?)<\/thead>/i);
  if (theadMatch?.[1]) {
    const thRegex = /<th\b([^>]*)>([\s\S]*?)<\/th>/gi;
    let thMatch: RegExpExecArray | null;
    while ((thMatch = thRegex.exec(theadMatch[1])) !== null) {
      const thAttrs = thMatch[1] ?? "";
      const thBody = thMatch[2] ?? "";
      if (!/header-column/i.test(thAttrs) && !/colspan\s*=\s*["']?2/i.test(thAttrs)) {
        continue;
      }
      const text = stripTags(thBody);
      const tier = resolveTierFromHeader(text);
      const iso = parseWibTimestamp(text);
      if (tier && iso && !tierUpdatedAt[tier]) {
        tierUpdatedAt[tier] = iso;
      }
    }
  }

  // Parse body rows
  const trRegex = /<tr\b([^>]*class="[^"]*m-table-body-row[^"]*"[^>]*)>([\s\S]*?)<\/tr>/gi;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRegex.exec(scope)) !== null) {
    const trAttrs = trMatch[1] ?? "";
    const trBody = trMatch[2] ?? "";
    const codeAttr = getAttr(trAttrs, "code");

    const cells: RawCell[] = [];
    const tdRegex = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
    let tdMatch: RegExpExecArray | null;
    while ((tdMatch = tdRegex.exec(trBody)) !== null) {
      const tdAttrs = tdMatch[1] ?? "";
      const tdBody = tdMatch[2] ?? "";
      const className = getAttr(tdAttrs, "class") ?? "";
      cells.push({
        rateTypeAttr: getAttr(tdAttrs, "rate-type"),
        isFirstColumn: /\bfirst-column\b/.test(className),
        text: stripTags(tdBody),
      });
    }

    const currency = extractCurrencyFromCells(codeAttr, cells);
    if (!currency || seenCurrencies.has(currency)) continue;

    const built = buildRatesFromRow(currency, cells);
    const hasAnyQuote = built.rates.some((r) => r.buy !== null || r.sell !== null);
    if (!hasAnyQuote) continue;

    seenCurrencies.add(currency);
    rates.push(...built.rates);
    if (built.usedPositionalFallback) {
      positionalFallbackCurrencies.push(currency);
    }
  }

  if (positionalFallbackCurrencies.length > 0) {
    warnings.push(
      `Used positional fallback for ${positionalFallbackCurrencies.length} currencies (missing rate-type attributes): ${positionalFallbackCurrencies.join(", ")}`,
    );
  }

  return {
    sourceUpdatedAt: pickSourceUpdatedAt(tierUpdatedAt),
    tierUpdatedAt,
    rates,
    warnings,
  };
}
