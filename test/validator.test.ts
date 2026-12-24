import { describe, expect, it } from "vitest";
import { computePayloadHash, validateRates } from "../src/adapters/bca/validator";
import type { NormalizedRate } from "../src/adapters/types";

function makeValidBatch(): NormalizedRate[] {
  const base: Array<{ currency: string; buy: number; sell: number }> = [
    { currency: "USD", buy: 18360, sell: 18480 },
    { currency: "SGD", buy: 14062.53, sell: 14162.53 },
    { currency: "EUR", buy: 19200, sell: 19400 },
    { currency: "AUD", buy: 11500, sell: 11650 },
    { currency: "CAD", buy: 12800, sell: 12950 },
    { currency: "CHF", buy: 20100, sell: 20300 },
    { currency: "NZD", buy: 10500, sell: 10650 },
    { currency: "GBP", buy: 22900, sell: 23150 },
    { currency: "HKD", buy: 2350, sell: 2390 },
    { currency: "JPY", buy: 118, sell: 121 },
    { currency: "CNH", buy: 2722.01, sell: 2789.77 },
  ];

  return base.flatMap(({ currency, buy, sell }): NormalizedRate[] => [
    { currency, rateType: "e_rate", buy, sell },
    { currency, rateType: "tt_counter", buy: buy - 5, sell: sell + 5 },
    { currency, rateType: "bank_notes", buy: null, sell: null },
  ]);
}

describe("BCA validator", () => {
  it("accepts a valid batch of 11 currencies including USD, SGD, CNH", () => {
    const result = validateRates(makeValidBatch());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rates.length).toBe(11 * 3);
    }
  });

  it("rejects sell < buy", () => {
    const rates = makeValidBatch().map((r) =>
      r.currency === "CNH" && r.rateType === "e_rate" ? { ...r, buy: 2800, sell: 2789.77 } : r,
    );
    const result = validateRates(rates);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("validation_error");
    }
  });

  it("rejects buy <= 0", () => {
    const rates = makeValidBatch().map((r) =>
      r.currency === "USD" && r.rateType === "e_rate" ? { ...r, buy: 0, sell: 18480 } : r,
    );
    const result = validateRates(rates);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("validation_error");
    }
  });

  it("rejects spread >= 25%", () => {
    const rates = makeValidBatch().map((r) =>
      r.currency === "CNH" && r.rateType === "e_rate" ? { ...r, buy: 2000, sell: 2500 } : r,
    );
    const result = validateRates(rates);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("validation_error");
    }
  });

  it("rejects batches with fewer than 10 distinct currencies", () => {
    const rates = makeValidBatch().filter((r) =>
      ["USD", "SGD", "CNH", "EUR", "AUD"].includes(r.currency),
    );
    const result = validateRates(rates);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("validation_error");
    }
  });

  it("rejects batches missing anchor currency CNH", () => {
    const rates = makeValidBatch().filter((r) => r.currency !== "CNH");
    const result = validateRates(rates);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("validation_error");
    }
  });

  it("rejects > 10% single-tick anomaly jump relative to previousRates", () => {
    const previous = makeValidBatch();
    const jumped = makeValidBatch().map((r) =>
      r.currency === "CNH" && r.rateType === "e_rate"
        ? { ...r, buy: Number((r.buy! * 1.12).toFixed(2)), sell: Number((r.sell! * 1.12).toFixed(2)) }
        : r,
    );
    const result = validateRates(jumped, previous);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("anomaly_rejected");
    }
  });

  it("produces order-independent SHA-256 payloadHash that changes on 0.01 CNH shift", async () => {
    const original = makeValidBatch();
    const shuffled = [...original].reverse();
    const shifted = original.map((r) =>
      r.currency === "CNH" && r.rateType === "e_rate"
        ? { ...r, sell: Number((r.sell! + 0.01).toFixed(2)) }
        : r,
    );

    const hashA = await computePayloadHash(original);
    const hashB = await computePayloadHash(shuffled);
    const hashC = await computePayloadHash(shifted);

    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);
  });
});
