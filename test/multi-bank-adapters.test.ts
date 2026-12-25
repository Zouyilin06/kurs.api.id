import { describe, expect, it } from "vitest";
import { isWafChallengeHtml } from "../src/adapters/bca/parser";
import {
  parseCimbHtmlStreamWithMeta,
  parseCimbHtmlString,
  parseCimbTimestamp,
} from "../src/adapters/cimb/parser";
import {
  parseOcbcHtmlStreamWithMeta,
  parseOcbcHtmlString,
  parseOcbcTimestamp,
} from "../src/adapters/ocbc/parser";
import { listAdapters } from "../src/adapters/registry";
import { getBankValidationOptions, validateRates } from "../src/adapters/validator";
import { resolveCurrencyAlias } from "../src/api/aliases";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import cimbHtmlRaw from "./fixtures/cimb-kurs.html?raw";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import ocbcHtmlRaw from "./fixtures/ocbc-en-kurs.html?raw";

const cimbHtml = cimbHtmlRaw as string;
const ocbcHtml = ocbcHtmlRaw as string;

describe("Multi-bank adapters & registry", () => {
  it("registers bca, cimb, and ocbc in the adapter registry", () => {
    const codes = listAdapters().map((a) => a.code);
    expect(codes).toContain("bca");
    expect(codes).toContain("cimb");
    expect(codes).toContain("ocbc");
  });

  it("resolves RMB/CNY/CNH currency aliases accurately per bank", () => {
    expect(resolveCurrencyAlias("bca", "RMB")).toEqual({
      canonical: "CNH",
      requested: "RMB",
      aliased: true,
    });
    expect(resolveCurrencyAlias("ocbc", "CNY")).toEqual({
      canonical: "CNH",
      requested: "CNY",
      aliased: true,
    });
    expect(resolveCurrencyAlias("cimb", "CNH")).toEqual({
      canonical: "CNY",
      requested: "CNH",
      aliased: true,
    });
    expect(resolveCurrencyAlias("cimb", "RMB")).toEqual({
      canonical: "CNY",
      requested: "RMB",
      aliased: true,
    });
  });

  it("parses and validates real CIMB fixture via both string and streaming HTMLRewriter", async () => {
    const fromString = parseCimbHtmlString(cimbHtml);
    const fromStream = await parseCimbHtmlStreamWithMeta(
      new Response(cimbHtml, { status: 200, headers: { "Content-Type": "text/html" } }),
    );

    expect(isWafChallengeHtml(fromStream.pageTitle)).toBe(false);
    expect(fromString.rates.length).toBe(15);
    expect(fromStream.rates.length).toBe(15);
    expect(fromString.sourceUpdatedAt).toBe("2026-12-23T07:45:02.000Z");
    expect(fromStream.sourceUpdatedAt).toBe("2026-12-23T07:45:02.000Z");

    const cny = fromStream.rates.find((r) => r.currency === "CNY" && r.rateType === "e_rate");
    expect(cny).toEqual({ currency: "CNY", rateType: "e_rate", buy: 2737, sell: 2752 });

    const validated = validateRates(
      fromStream.rates,
      undefined,
      getBankValidationOptions("cimb"),
    );
    expect(validated.ok).toBe(true);
  });

  it("parses CIMB DD/MM/YYYY WIB timestamp to UTC ISO-8601", () => {
    expect(parseCimbTimestamp("Indicative rate 23/12/2026,  14:45:02")).toBe(
      "2026-12-23T07:45:02.000Z",
    );
    expect(parseCimbTimestamp("invalid")).toBeNull();
  });

  it("parses and validates real OCBC fixture via both string and streaming HTMLRewriter", async () => {
    const fromString = parseOcbcHtmlString(ocbcHtml);
    const fromStream = await parseOcbcHtmlStreamWithMeta(
      new Response(ocbcHtml, { status: 200, headers: { "Content-Type": "text/html" } }),
    );

    expect(isWafChallengeHtml(fromStream.pageTitle)).toBe(false);
    expect(new Set(fromString.rates.map((r) => r.currency)).size).toBe(11);
    expect(fromString.rates.length).toBe(22);
    expect(fromStream.rates.length).toBe(22);
    expect(fromString.sourceUpdatedAt).toBe("2026-12-25T06:23:38.000Z");
    expect(fromStream.sourceUpdatedAt).toBe("2026-12-25T06:23:38.000Z");

    const cnhTt = fromStream.rates.find((r) => r.currency === "CNH" && r.rateType === "tt_counter");
    expect(cnhTt).toEqual({ currency: "CNH", rateType: "tt_counter", buy: 2708.71, sell: 2803.44 });

    const validated = validateRates(
      fromStream.rates,
      undefined,
      getBankValidationOptions("ocbc"),
    );
    expect(validated.ok).toBe(true);
  });

  it("parses OCBC ISO-local WIB timestamp to UTC ISO-8601", () => {
    expect(parseOcbcTimestamp("2026-12-25T13:23:38")).toBe("2026-12-25T06:23:38.000Z");
    expect(parseOcbcTimestamp("bad")).toBeNull();
  });
});
