import type { NormalizedRate } from "../types";
import {
  getBankValidationOptions,
  validateRates as validateRatesShared,
  type ValidationResult,
} from "../validator";

export { RateTypeSchema, NormalizedRateSchema, computePayloadHash } from "../validator";
export type { ValidationResult } from "../validator";

export function validateRates(
  rates: NormalizedRate[],
  previousRates?: NormalizedRate[],
): ValidationResult {
  return validateRatesShared(rates, previousRates, getBankValidationOptions("bca"));
}
