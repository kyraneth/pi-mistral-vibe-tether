import { randomUUID } from "node:crypto";
import type { Category, Lane, ReasonCode, Retry } from "pi-tether-core/allowance";
import { PROVIDER_ID } from "./event-bridge.js";

const RETRY_CATEGORIES = new Map<string, Category>([
  ["rate_limited", "throttle"],
  ["server_error", "server"],
  ["timed_out", "timeout"],
  ["connection", "network"],
  ["unknown", "unknown"],
]);

/**
 * A `_session/retrying` notification becomes a notice with category only.
 * Detail prose, turn IDs and attempt timing are deliberately excluded; a
 * retry notice is never an execution, attempt count or quota observation.
 */
export function retryNoticeFact(
  params: unknown,
  options: { lane: Lane; at?: number } = {
    lane: { selector: null, scopeRef: null, binding: "verified", bindingBasis: "same-session" },
  },
): Retry {
  const record =
    typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  const raw = record.category;
  const uncertainty: ReasonCode[] = [];
  let category: Category = "unknown";
  let confidence: "confirmed" | "uncertain" = "uncertain";
  if (typeof raw !== "string" || raw.length === 0) {
    uncertainty.push(raw === undefined ? "missing_field" : "invalid_field");
  } else {
    const mapped = RETRY_CATEGORIES.get(raw.toLowerCase());
    if (mapped) {
      category = mapped;
      confidence = "confirmed";
    } else {
      uncertainty.push("unknown_code");
    }
  }
  return {
    schema: "pi-provider-retry/v1",
    observationId: randomUUID(),
    provider: PROVIDER_ID,
    lane: { ...options.lane },
    receivedAt: options.at ?? Date.now(),
    uncertainty,
    layer: "vendor-turn",
    phase: "notice",
    chainRef: null,
    failedAttempt: null,
    nextAttempt: null,
    maxAttempts: null,
    delayMs: null,
    httpStatus: null,
    category,
    evidenceClass: "typed",
    confidence,
    outcome: null,
  };
}
