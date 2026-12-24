import { BcaAdapter } from "./bca";
import type { BankAdapter } from "./types";

const adapters = new Map<string, BankAdapter>([["bca", new BcaAdapter()]]);

export function getAdapter(code: string): BankAdapter | undefined {
  return adapters.get(code.trim().toLowerCase());
}

export function listAdapters(): BankAdapter[] {
  return Array.from(adapters.values());
}
