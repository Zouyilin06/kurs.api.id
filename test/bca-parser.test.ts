import { describe, expect, it } from "vitest";
import {
  isWafChallengeHtml,
  parseBcaHtmlStream,
  parseBcaHtmlString,
  parseNumberLocale,
  parseWibTimestamp,
} from "../src/adapters/bca/parser";
// @ts-expect-error Vite ?raw import for captured HTML fixture
import fixtureHtmlRaw from "./fixtures/bca-en-kurs.html?raw";

const fixtureHtml = fixtureHtmlRaw as string;

describe("BCA parser", () => {
  it("parses real captured fixture via parseBcaHtmlString", () => {
    const parsed = parseBcaHtmlString(fixtureHtml);
    const currencies = new Set(parsed.rates.map((r) => r.currency));

    expect(currencies.size).toBe(18);
    expect(parsed.rates.length).toBe(18 * 3);
    expect(parsed.sourceUpdatedAt).toBe("2026-12-24T07:27:00.000Z");

    const cnhERate = parsed.rates.find((r) => r.currency === "CNH" && r.rateType === "e_rate");
    expect(cnhERate).toEqual({
      currency: "CNH",
      rateType: "e_rate",
      buy: 2722.01,
      sell: 2789.77,
    });

    const cnhBankNotes = parsed.rates.find(
      (r) => r.currency === "CNH" && r.rateType === "bank_notes",
    );
    expect(cnhBankNotes).toEqual({
      currency: "CNH",
      rateType: "bank_notes",
      buy: null,
      sell: null,
    });

    const usdERate = parsed.rates.find((r) => r.currency === "USD" && r.rateType === "e_rate");
    expect(usdERate).toEqual({
      currency: "USD",
      rateType: "e_rate",
      buy: 18360,
      sell: 18480,
    });
  });

  it("parses real captured fixture via streaming HTMLRewriter (parseBcaHtmlStream)", async () => {
    const response = new Response(fixtureHtml, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
    const parsed = await parseBcaHtmlStream(response);
    const currencies = new Set(parsed.rates.map((r) => r.currency));

    expect(currencies.size).toBe(18);
    expect(parsed.rates.length).toBe(18 * 3);
    expect(parsed.sourceUpdatedAt).toBe("2026-12-24T07:27:00.000Z");

    const cnhERate = parsed.rates.find((r) => r.currency === "CNH" && r.rateType === "e_rate");
    expect(cnhERate).toEqual({
      currency: "CNH",
      rateType: "e_rate",
      buy: 2722.01,
      sell: 2789.77,
    });

    const cnhBankNotes = parsed.rates.find(
      (r) => r.currency === "CNH" && r.rateType === "bank_notes",
    );
    expect(cnhBankNotes).toEqual({
      currency: "CNH",
      rateType: "bank_notes",
      buy: null,
      sell: null,
    });

    const usdERate = parsed.rates.find((r) => r.currency === "USD" && r.rateType === "e_rate");
    expect(usdERate).toEqual({
      currency: "USD",
      rateType: "e_rate",
      buy: 18360,
      sell: 18480,
    });
  });

  it("falls back to positional td parsing with a warning when rate-type attributes are stripped", async () => {
    const strippedHtml = fixtureHtml.replace(/\s+rate-type="[^"]*"/g, "");

    const fromString = parseBcaHtmlString(strippedHtml);
    expect(fromString.warnings.length).toBeGreaterThan(0);
    expect(new Set(fromString.rates.map((r) => r.currency)).size).toBe(18);
    expect(
      fromString.rates.find((r) => r.currency === "CNH" && r.rateType === "e_rate"),
    ).toEqual({
      currency: "CNH",
      rateType: "e_rate",
      buy: 2722.01,
      sell: 2789.77,
    });

    const fromStream = await parseBcaHtmlStream(new Response(strippedHtml));
    expect(fromStream.warnings.length).toBeGreaterThan(0);
    expect(new Set(fromStream.rates.map((r) => r.currency)).size).toBe(18);
    expect(
      fromStream.rates.find((r) => r.currency === "CNH" && r.rateType === "e_rate"),
    ).toEqual({
      currency: "CNH",
      rateType: "e_rate",
      buy: 2722.01,
      sell: 2789.77,
    });
  });

  it("parses EN and ID locale numbers identically and normalizes zero/empty values to null", () => {
    expect(parseNumberLocale("2.788,94")).toBe(2788.94);
    expect(parseNumberLocale("2,788.94")).toBe(2788.94);
    expect(parseNumberLocale("2.788,94")).toBe(parseNumberLocale("2,788.94"));
    expect(parseNumberLocale("18,360.00")).toBe(18360);
    expect(parseNumberLocale("18.360,00")).toBe(18360);
    expect(parseNumberLocale("0")).toBeNull();
    expect(parseNumberLocale("0.00")).toBeNull();
    expect(parseNumberLocale("0,00")).toBeNull();
    expect(parseNumberLocale("-")).toBeNull();
    expect(parseNumberLocale("")).toBeNull();
  });

  it("converts WIB timestamps to ISO-8601 UTC", () => {
    expect(parseWibTimestamp("24 Dec 2026 / 14:27 WIB")).toBe("2026-12-24T07:27:00.000Z");
    expect(parseWibTimestamp("24 December 2026 14:27 WIB")).toBe("2026-12-24T07:27:00.000Z");
    expect(parseWibTimestamp("not a timestamp")).toBeNull();
  });

  it("detects WAF challenge pages without false-positiving on real BCA HTML", () => {
    expect(isWafChallengeHtml(fixtureHtml)).toBe(false);
    expect(isWafChallengeHtml("<title>Just a moment...</title>")).toBe(true);
    expect(isWafChallengeHtml('<div class="cf-chl-bypass">challenge-platform</div>')).toBe(true);
    expect(isWafChallengeHtml("<html><body>Checking your browser before accessing</body></html>")).toBe(
      true,
    );
  });
});
