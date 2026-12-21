import type { Retry } from "pi-tether-core/allowance";

/** Reads validated provider facts from a fake journal entry payload. */
export function providedFacts(entries: Array<{ entryType: string; data: any }>): Array<{ event: string; data: any }> {
  return entries
    .filter((entry) => entry.entryType === "pi-tether-core:fact/v1")
    .map((entry) => entry.data as { event: string; data: any });
}

export function isRetryFact(value: unknown): value is Retry {
  return typeof value === "object" && value !== null && (value as Retry).schema === "pi-provider-retry/v1";
}
