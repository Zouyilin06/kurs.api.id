import { BcaAdapter } from "./bca";
import { CimbAdapter } from "./cimb";
import { OcbcAdapter } from "./ocbc";
import type { BankAdapter } from "./types";

const adapters = new Map<string, BankAdapter>([
  ["bca", new BcaAdapter()],
  ["cimb", new CimbAdapter()],
  ["ocbc", new OcbcAdapter()],
]);

export function getAdapter(code: string): BankAdapter | undefined {
  return adapters.get(code.trim().toLowerCase());
}

export function listAdapters(): BankAdapter[] {
  return Array.from(adapters.values());
}
