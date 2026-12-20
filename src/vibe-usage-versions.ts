/**
 * Verified Mistral Vibe `agentInfo.version` sets for ACP `PromptResponse.usage`.
 * The classifier and the unqualified-version disclosure both read these sets:
 * - `PER_TURN_USAGE_VERSIONS`: verified to report per-turn deltas (`usage - usage_at_start`).
 * - `CUMULATIVE_USAGE_VERSIONS`: verified to report session-cumulative totals.
 * Any unqualified or malformed version is classified as `"unknown"`: its raw
 * counters are preserved verbatim as evidence, and the bridge normalizes them
 * with the newest qualified semantics (3.2.0 per-turn deltas) instead of
 * withholding them, flagging the assumption in the record.
 */
// 3.2.4: same `_usage(session, at_start)` as 3.2.0 (vibe/acp/agent.py); its
// baseline is taken when the turn starts after the session goes idle. Observed
// per turn on a live two-turn session (input 6,716 then 6,735). 3.2.7: same
// `_usage` and `_send_usage_update` as 3.2.4; live input 6,765 then 6,778.
export const PER_TURN_USAGE_VERSIONS: ReadonlySet<string> = new Set(["3.2.0", "3.2.4", "3.2.7"]);
export const CUMULATIVE_USAGE_VERSIONS: ReadonlySet<string> = new Set(["3.1.5"]);

export type PromptUsageFormat = "per_turn_delta" | "cumulative" | "unknown";

export function classifyPromptUsageFormat(agentVersion: string | undefined): PromptUsageFormat {
  if (typeof agentVersion !== "string") return "unknown";
  const normalized = agentVersion.trim();
  if (PER_TURN_USAGE_VERSIONS.has(normalized)) return "per_turn_delta";
  if (CUMULATIVE_USAGE_VERSIONS.has(normalized)) return "cumulative";
  return "unknown";
}

export function promptUsageIsPerTurnDelta(agentVersion: string | undefined): boolean {
  return classifyPromptUsageFormat(agentVersion) === "per_turn_delta";
}
