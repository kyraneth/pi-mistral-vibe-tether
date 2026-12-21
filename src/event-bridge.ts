/**
 * ACP `session/update` → Pi's AssistantMessageEventStream.
 *
 * The bridge is the only writer of Pi's assistant message. It materializes
 * text and thinking blocks from the transport's chunk updates, and
 * materializes a Pi `toolCall` only when the handoff broker surfaced one of
 * Pi's own tools — vendor `tool_call` updates never become Pi tool calls.
 */

import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
} from "@earendil-works/pi-ai";

import { applyTetherUsage, type TetherCostBasis, type TetherUsageInput } from "pi-tether-core/usage";
import { modelCostStatus } from "./catalog.js";
import { sanitizeUntrustedDiagnostic } from "./errors.js";

export const PROVIDER_ID = "mistral-vibe";

/** Terms Vibe never counts and Mistral never charges (see publishUsage). */
const VIBE_ZERO_RATED = ["cacheWrite"] as const;

/** Session-cumulative token counters as the ACP prompt terminal reports them. */
export interface CumulativeUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  /**
   * Highest session-cumulative `totalTokens` observed from a total-only
   * terminal, when one was reported. Carried only by watermark snapshots;
   * never derived from the split counters, and absent (not zero) until a
   * total-only cumulative observation exists.
   */
  totalTokens?: number | null;
}

/** Counters exactly as the transport reported them; null means not reported. */
export interface TransportUsageCounters {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  totalTokens: number | null;
}

/** Verified ACP terminal usage shape for the observed `vibe-acp` build. */
export type PromptUsageFormat = "per_turn_delta" | "cumulative" | "unknown";

/**
 * Reconciliation marker for a terminal read with assumed 3.2.0 semantics.
 *
 * An unqualified `vibe-acp` build is normalized with the newest qualified
 * shape (per-turn deltas) instead of withholding its counters. The value names
 * the assumption so a consumer can reinterpret the raw wire counters.
 */
export const ASSUMED_PER_TURN_INTERPRETATION = "assumed-per-turn-delta-as-3.2.0";

/** ACP prompt terminal: `{stopReason, usage}`. */
export interface AcpPromptResult {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    totalTokens?: number;
  };
}

export interface UsageReport {
  availability: "reported" | "unavailable";
  spend: {
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    total: number | null;
  } | null;
  contextTokens: number | null;
  contextSize: number | null;
  costKnown: boolean;
  costBasis: TetherCostBasis;
  estimatedCost: {
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    total: number | null;
  } | null;
}

export interface SessionUsageWatermark {
  current(): CumulativeUsageSnapshot;
  advance(next: CumulativeUsageSnapshot): void;
}

export function createSessionUsageWatermark(
  initial?: Partial<CumulativeUsageSnapshot>,
): SessionUsageWatermark {
  let currentState: CumulativeUsageSnapshot = {
    inputTokens: initial?.inputTokens ?? 0,
    outputTokens: initial?.outputTokens ?? 0,
    cachedReadTokens: initial?.cachedReadTokens ?? 0,
  };
  let currentTotalTokens: number | null = finite(initial?.totalTokens)
    ? initial.totalTokens
    : null;
  return {
    current(): CumulativeUsageSnapshot {
      return currentTotalTokens === null
        ? { ...currentState }
        : { ...currentState, totalTokens: currentTotalTokens };
    },
    advance(next: CumulativeUsageSnapshot): void {
      currentState = {
        inputTokens: Math.max(currentState.inputTokens, next.inputTokens),
        outputTokens: Math.max(currentState.outputTokens, next.outputTokens),
        cachedReadTokens: Math.max(currentState.cachedReadTokens, next.cachedReadTokens),
      };
      if (finite(next.totalTokens)) {
        currentTotalTokens = Math.max(currentTotalTokens ?? next.totalTokens, next.totalTokens);
      }
    },
  };
}

function resolveCostStatus(
  modelIdOrSpec: string | { id: string; costKnown?: unknown; costBasis?: unknown },
): { costKnown: boolean; costBasis: TetherCostBasis } {
  if (typeof modelIdOrSpec === "string") {
    const basis = modelCostStatus(modelIdOrSpec);
    return { costKnown: basis === "list-price-estimate", costBasis: basis };
  }
  if (
    modelIdOrSpec.costKnown === false ||
    modelIdOrSpec.costBasis === "unavailable"
  ) {
    return { costKnown: false, costBasis: "unavailable" };
  }
  const basis = modelCostStatus(modelIdOrSpec as any);
  return { costKnown: basis === "list-price-estimate", costBasis: basis };
}

export function buildUsageReport(input: {
  availability: "reported" | "unavailable";
  spend: UsageReport["spend"];
  contextTokens: number | null;
  contextSize: number | null;
  costKnown: boolean;
  costBasis: TetherCostBasis;
  estimatedCost: UsageReport["estimatedCost"];
}): UsageReport {
  return { ...input };
}

export function createUnavailableUsageReport(
  modelIdOrSpec: string | { id: string; costKnown?: boolean; costBasis?: TetherCostBasis },
  extra?: Partial<UsageReport>,
): UsageReport {
  const { costKnown, costBasis } = resolveCostStatus(modelIdOrSpec);
  return {
    availability: "unavailable",
    spend: null,
    contextTokens: extra?.contextTokens ?? null,
    contextSize: extra?.contextSize ?? null,
    costKnown,
    costBasis,
    estimatedCost: null,
  };
}

export interface EventBridge {
  handleUpdate(update: any): void;
  /** Materialize a Pi tool call backed by a blocked MCP invocation. */
  pushToolCall(call: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }): void;
  /**
   * Apply the prompt terminal: usage, stop reason, final text safety net.
   * `promptStartUsage` is the session watermark observed before the ACP
   * prompt, needed to read a per-turn terminal that spans tool-handoff
   * episodes without re-charging an earlier episode.
   */
  applyResult(result: AcpPromptResult, promptStartUsage?: CumulativeUsageSnapshot): void;
  /** Append a provider diagnostic as a text block (used for exit detail). */
  appendMarker(text: string): void;
  /** Close any open text/thinking block before `toolcall_end` or `done`. */
  finalizeBlocks(): void;
  getOutput(): AssistantMessage;
  getCumulativeUsage(): CumulativeUsageSnapshot;
  getUsageReport(): UsageReport;
  commitUsage(): CumulativeUsageSnapshot;
  started(): boolean;
}

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

const ZERO_USAGE: CumulativeUsageSnapshot = {
  inputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
};

/**
 * Per-turn delta from session-cumulative counters.
 *
 * The transport's `inputTokens` includes `cachedReadTokens`, so the fresh
 * input is the input delta minus the cache delta.
 */
export function reportedCounters(
  current: AcpPromptResult["usage"] | TransportUsageCounters,
): TransportUsageCounters {
  const inputTokens = finite(current?.inputTokens) ? current.inputTokens : null;
  const outputTokens = finite(current?.outputTokens) ? current.outputTokens : null;
  const cachedReadTokens = finite(current?.cachedReadTokens) ? current.cachedReadTokens : null;
  const totalTokens = finite(current?.totalTokens) ? current.totalTokens : null;
  return { inputTokens, outputTokens, cachedReadTokens, totalTokens };
}

interface CountersLike {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedReadTokens?: number | null;
}

/**
 * Lift per-turn delta counters into the session-cumulative space the shared
 * delta arithmetic already uses.
 *
 * Vibe 3.2.0 reports `usage - usage_at_start`; adding the session watermark
 * observed before the prompt recovers session-cumulative totals. The same
 * helper serves the verified 3.2.0 path and an unqualified build read with
 * assumed 3.2.0 semantics, so both run one arithmetic. A counter the
 * transport did not report is left exactly as reported, never invented.
 */
function accumulatePerTurnUsage<T extends CountersLike | undefined>(
  usage: T,
  baseline: CumulativeUsageSnapshot,
): T {
  if (usage === undefined) return usage;
  const accumulated: CountersLike = { ...usage };
  const lift = (value: unknown, base: number): number | undefined =>
    finite(value) ? base + value : undefined;
  const input = lift(usage.inputTokens, baseline.inputTokens);
  const output = lift(usage.outputTokens, baseline.outputTokens);
  const cacheRead = lift(usage.cachedReadTokens, baseline.cachedReadTokens);
  if (input !== undefined) accumulated.inputTokens = input;
  if (output !== undefined) accumulated.outputTokens = output;
  if (cacheRead !== undefined) accumulated.cachedReadTokens = cacheRead;
  return accumulated as T;
}

export interface UsageDelta {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: null;
  reasoning: null;
  /** Vibe's reported transport total for the attributable counters. */
  totalTokens: number | null;
  present: boolean;
  ambiguous: boolean;
  reason: string | null;
  raw: TransportUsageCounters;
  nextCumulative: CumulativeUsageSnapshot;
}

/**
 * Per-turn delta from session-cumulative counters.
 *
 * The transport's `inputTokens` includes `cachedReadTokens`, so the fresh
 * input is the input delta minus the cache delta. A counter that moved
 * backwards is not clamped to zero: it makes the episode unbounded, so the
 * raw values stay as evidence and no spend is attributed.
 */
export function deltaUsage(
  current: AcpPromptResult["usage"] | TransportUsageCounters,
  previous?: CumulativeUsageSnapshot,
): UsageDelta {
  const prev = previous ?? ZERO_USAGE;
  const raw = reportedCounters(current);
  const present =
    raw.inputTokens !== null || raw.outputTokens !== null || raw.cachedReadTokens !== null;
  if (!present) {
    return {
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      reasoning: null,
      totalTokens: null,
      present: false,
      ambiguous: false,
      reason: "no terminal usage counters reported",
      raw,
      nextCumulative: { ...prev },
    };
  }
  const dropped = (["inputTokens", "outputTokens", "cachedReadTokens"] as const).filter(
    (key) => raw[key] !== null && raw[key]! < prev[key],
  );
  if (dropped.length > 0) {
    return {
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      reasoning: null,
      totalTokens: null,
      present: true,
      ambiguous: true,
      reason: `cumulative ${dropped.join(", ")} moved below the session baseline`,
      raw,
      nextCumulative: { ...prev },
    };
  }
  const inputDelta = raw.inputTokens === null ? null : raw.inputTokens - prev.inputTokens;
  const cacheDelta =
    raw.cachedReadTokens === null ? null : raw.cachedReadTokens - prev.cachedReadTokens;
  const output = raw.outputTokens === null ? null : raw.outputTokens - prev.outputTokens;
  let input: number | null = null;
  if (inputDelta !== null && cacheDelta !== null) {
    if (cacheDelta > inputDelta) {
      return {
        input: null,
        output: null,
        cacheRead: null,
        cacheWrite: null,
        reasoning: null,
        totalTokens: null,
        present: true,
        ambiguous: true,
        reason: "cached-read growth exceeded total input growth",
        raw,
        nextCumulative: {
          inputTokens: raw.inputTokens ?? prev.inputTokens,
          outputTokens: raw.outputTokens ?? prev.outputTokens,
          cachedReadTokens: raw.cachedReadTokens ?? prev.cachedReadTokens,
        },
      };
    }
    input = inputDelta - cacheDelta;
  }
  const totalTokens =
    input !== null && output !== null && cacheDelta !== null
      ? input + cacheDelta + output
      : null;
  return {
    input,
    output,
    cacheRead: cacheDelta,
    cacheWrite: null,
    reasoning: null,
    totalTokens,
    present: true,
    ambiguous: false,
    reason: null,
    raw,
    nextCumulative: {
      inputTokens: raw.inputTokens ?? prev.inputTokens,
      outputTokens: raw.outputTokens ?? prev.outputTokens,
      cachedReadTokens: raw.cachedReadTokens ?? prev.cachedReadTokens,
    },
  };
}

export function isVibeCompactionUpdate(update: any): boolean {
  if (!update || typeof update !== "object") return false;
  if (update._meta?.checkpoint_kind === "compaction") return true;
  const sessionUpdate = update.sessionUpdate;
  if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") {
    return false;
  }
  return (
    update.title === "Compacting conversation history..." ||
    update.title === "Compacted conversation history"
  );
}

export function mapStopReason(
  reason: string | undefined,
): "stop" | "length" | "toolUse" | "aborted" | "error" {
  switch (reason) {
    case "max_tokens":
    case "max_output_tokens":
      return "length";
    case "cancelled":
      return "aborted";
    case "end_turn":
      return "stop";
    case "max_turn_requests":
    case "refusal":
      return "error";
    default:
      return "error";
  }
}

export interface UsageObservation {
  /** Counters exactly as the transport reported them, before any lift. */
  raw: TransportUsageCounters;
  /** Episode baseline the delta was measured against. */
  baseline: CumulativeUsageSnapshot;
  /**
   * Session watermark observed before the ACP prompt. Present only when a
   * per-turn terminal was lifted into session-cumulative space; one prompt can
   * span several episodes, so this is not the same as `baseline`.
   */
  promptStart?: CumulativeUsageSnapshot;
  /** Session-cumulative counters the delta arithmetic actually used. */
  cooked?: TransportUsageCounters;
  attributed: boolean;
  reason: string | null;
  /** Set when the raw wire counters were read with assumed 3.2.0 semantics. */
  interpretedAs?: typeof ASSUMED_PER_TURN_INTERPRETATION;
  /**
   * Same-episode counters filled from a corroborating `_meta` snapshot. Only
   * the cache breakdown is filled, and only when input and output both match.
   * A lifted terminal keeps the keys and source here; its filled value is
   * visible in `cooked` because corroboration runs in the same space.
   */
  corroborated?: TransportUsageCounters;
  corroboratedFrom?: "usage_update._meta";
  corroboratedKeys?: Array<"cachedReadTokens">;
}

export function createEventBridge(
  stream: Pick<AssistantMessageEventStream, "push">,
  model: Model<any>,
  options?: {
    previousUsage?: CumulativeUsageSnapshot;
    watermark?: SessionUsageWatermark;
    onCompactionDetected?: (update: any) => void;
    /** Verified terminal shape for the observed transport build. */
    usageFormat?: PromptUsageFormat;
    /** Vendor build identifier, recorded as metadata only. */
    agentVersion?: string;
  },
): EventBridge {
  let started = false;
  let textBlock: { index: number; text: string } | undefined;
  let thinkingBlock: { index: number; text: string } | undefined;
  let lastStepUsed: number | undefined;
  let lastContextSize: number | undefined;
  const usageFormat = options?.usageFormat ?? "cumulative";
  // An unqualified build is attributed with the newest qualified semantics
  // (3.2.0 per-turn deltas) and flagged, rather than withheld.
  const usageAssumedPerTurn = usageFormat === "unknown";
  const versionVerified = !usageAssumedPerTurn;
  let spendAttribution: {
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    totalTokens: number | null;
  } | null = null;
  let spendReason: string | null = null;
  let observedTerminal: UsageObservation | null = null;
  let observedMeta: UsageObservation | null = null;
  /**
   * Raw total-only terminal kept separately from attributed spend. A lone
   * reported total must never replace supported per-episode deltas (or
   * their price); under the cumulative convention it is attributed only
   * as the change from the tracked cumulative total (or the whole total
   * at a zero baseline), and under the per-turn convention as this
   * turn's own total.
   */
  let totalOnlyTerminal: UsageObservation | null = null;
  let lastMetaCounters: TransportUsageCounters | null = null;
  const ambiguousSnapshots: Array<
    UsageObservation & { source: "prompt-result" | "usage_update._meta" }
  > = [];
  const turnBaseline: CumulativeUsageSnapshot = {
    ...(options?.watermark
      ? options.watermark.current()
      : (options?.previousUsage ?? ZERO_USAGE)),
  };
  let latestCumulative: CumulativeUsageSnapshot = { ...turnBaseline };
  /** Highest cumulative total observed on this session so far, if any. */
  let latestTotalTokens: number | null = finite(turnBaseline.totalTokens)
    ? turnBaseline.totalTokens
    : null;
  const costStatus = resolveCostStatus(model as any);
  const costKnown = costStatus.costKnown;
  const costBasis = costStatus.costBasis;

  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: PROVIDER_ID as any,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  (output.usage.cost as any).costKnown = costKnown;
  (output.usage.cost as any).costBasis = costBasis;
  (output as any).usageReport = {
    availability: "unavailable",
    spend: null,
    contextTokens: null,
    contextSize: null,
    costKnown,
    costBasis,
    estimatedCost: null,
  };

  function unverifiedVersionReason(): string {
    const version = options?.agentVersion
      ? sanitizeUntrustedDiagnostic(options.agentVersion)
      : "unknown";
    return `terminal usage format is unverified for vibe-acp ${version}`;
  }

  function assumedSemanticsReason(): string {
    return `${unverifiedVersionReason()}; interpreted as per-turn deltas using 3.2.0 arithmetic and attributed under that assumption`;
  }

  function metaOnlyReason(): string {
    return `${unverifiedVersionReason()}; attributed from the same-episode usage_update snapshot`;
  }

  function currentUsageReason(): string | null {
    if (usageAssumedPerTurn) {
      if (spendAttribution) {
        const reason = observedTerminal?.interpretedAs ? assumedSemanticsReason() : metaOnlyReason();
        return spendReason ? `${reason}; ${spendReason}` : reason;
      }
      if (!observedTerminal) {
        return observedMeta
          ? `${metaOnlyReason()}; ${spendReason ?? "counters were not attributable"}`
          : `${unverifiedVersionReason()}; no usage counters were reported for this episode`;
      }
      return `${assumedSemanticsReason()}; ${spendReason ?? "counters were not attributable"}`;
    }
    if (spendReason) return spendReason;
    if (spendAttribution) return null;
    if (lastStepUsed !== undefined) {
      return "vibe-acp reported context occupancy without attributable spend counters";
    }
    return "vibe-acp did not report attributable spend counters";
  }

  function estimateUsageCost(): TetherUsageInput["cost"] | undefined {
    // cacheWrite stays null here; the zeroRated declaration in
    // publishUsage is what makes core price it at 0.
    if (!spendAttribution || !costKnown || !model.cost) return undefined;
    const rates = model.cost as any;
    const price = (tokens: number | null, perMillion: unknown): number | null =>
      tokens === null || typeof perMillion !== "number"
        ? null
        : (perMillion / 1_000_000) * tokens;
    const input = price(spendAttribution.input, rates.input);
    const output = price(spendAttribution.output, rates.output);
    const cacheRead = price(spendAttribution.cacheRead, rates.cacheRead);
    const cacheWrite = null;
    const total =
      input !== null && output !== null && cacheRead !== null
        ? input + output + cacheRead
        : null;
    return {
      input,
      output,
      cacheRead,
      cacheWrite,
      total,
      basis: "list-price-estimate",
      totalFromProvider: false,
    };
  }

  function publishUsage(): void {
    applyTetherUsage(output, {
      // Vibe never reports a cache-write counter, and Mistral, which bills
      // every model Vibe serves here, has no cache-write charge: its price
      // table lists only Input, Cached input and Output
      // (https://docs.mistral.ai/inference/pricing, read 2026-12-15; see
      // MISTRAL_LIST_COSTS in catalog.ts). Declared explicitly, never
      // inferred from the catalog's zero rate: core prices the term at
      // exactly 0 and keeps the counter null.
      zeroRated: VIBE_ZERO_RATED,
      ...(spendAttribution ?? {}),
      contextTokens: lastStepUsed ?? null,
      totalTokens: spendAttribution?.totalTokens ?? null,
      basis: "vibe-acp-terminal",
      versionVerified,
      reason: currentUsageReason(),
      reconciliation: {
        agentVersion: options?.agentVersion
          ? sanitizeUntrustedDiagnostic(options.agentVersion)
          : null,
        usageFormat,
        ...(observedTerminal?.interpretedAs
          ? { interpretation: observedTerminal.interpretedAs }
          : {}),
        baseline: { ...turnBaseline },
        terminal: observedTerminal,
        meta: observedMeta,
        ...(totalOnlyTerminal ? { totalOnlyTerminal } : {}),
        ...(ambiguousSnapshots.length ? { ambiguous: [...ambiguousSnapshots] } : {}),
      },
      cost: estimateUsageCost(),
    });
    // Pi consumers still read these annotations from usage.cost; the shared
    // helper keeps only the standard cost fields.
    (output.usage.cost as any).costKnown = costKnown;
    (output.usage.cost as any).costBasis = costBasis;
    if (costKnown && spendAttribution) {
      (output.usage.cost as any).totalFromProvider = false;
    }
  }

  function syncUsageReport(): void {
    publishUsage();
    (output as any).usageReport = getUsageReport();
  }

  function corroborateTerminal(
    terminal: TransportUsageCounters,
    includeSnapshot: boolean,
  ): {
    counters: TransportUsageCounters;
    observation: Pick<UsageObservation, "corroborated" | "corroboratedFrom" | "corroboratedKeys">;
  } {
    const raw = terminal;
    const meta = lastMetaCounters;
    if (!meta) return { counters: raw, observation: {} };
    // Input and output together identify the snapshot. A cache-only overlap is
    // not proof of alignment, and a counter both sides report differently
    // means these are different observations; in either case the terminal
    // stays authoritative and no values are grafted onto it.
    if (
      raw.inputTokens === null ||
      raw.outputTokens === null ||
      meta.inputTokens === null ||
      meta.outputTokens === null ||
      raw.inputTokens !== meta.inputTokens ||
      raw.outputTokens !== meta.outputTokens
    ) {
      return { counters: raw, observation: {} };
    }
    if (
      raw.cachedReadTokens !== null &&
      meta.cachedReadTokens !== null &&
      raw.cachedReadTokens !== meta.cachedReadTokens
    ) {
      return { counters: raw, observation: {} };
    }
    if (
      raw.totalTokens !== null &&
      meta.totalTokens !== null &&
      raw.totalTokens !== meta.totalTokens
    ) {
      return { counters: raw, observation: {} };
    }
    if (raw.cachedReadTokens !== null || meta.cachedReadTokens === null) {
      return { counters: raw, observation: {} };
    }
    const counters: TransportUsageCounters = {
      ...raw,
      cachedReadTokens: meta.cachedReadTokens,
    };
    return {
      counters,
      observation: {
        ...(includeSnapshot ? { corroborated: { ...counters } } : {}),
        corroboratedFrom: "usage_update._meta",
        corroboratedKeys: ["cachedReadTokens"],
      },
    };
  }

  function applyCumulativeSnapshot(
    raw: AcpPromptResult["usage"],
    source: "prompt-result" | "usage_update._meta",
    promptStartUsage?: CumulativeUsageSnapshot,
  ): void {
    const reported = reportedCounters(raw);
    // Vibe 3.2.0 reports a whole-prompt delta, and an unverified build is read
    // with that same newest qualified semantics. Lift it with the watermark
    // observed before this ACP prompt: one prompt can span several episodes
    // through tool handoffs, and the episode baseline may already include
    // spend from an earlier episode of it. The raw wire counters stay as
    // reconciliation evidence.
    const lifted =
      source === "prompt-result" &&
      (usageAssumedPerTurn || usageFormat === "per_turn_delta");
    const liftBaseline = promptStartUsage ?? turnBaseline;
    const cooked = lifted
      ? reportedCounters(accumulatePerTurnUsage(reported, liftBaseline))
      : reported;
    const corroboration =
      source === "prompt-result"
        ? corroborateTerminal(cooked, !lifted)
        : { counters: cooked, observation: {} };
    const delta = deltaUsage(corroboration.counters, turnBaseline);
    if (!delta.present) {
      // No spend counters, but a reported total is still evidence: never
      // drop it silently, and never price it (the split stays null). How
      // it may be attributed depends on the qualified convention:
      // - cumulative: the reported total is a session-cumulative
      //   snapshot. Attributed only as the change from the cumulative
      //   total tracked on the shared watermark, or as the whole total
      //   when it is the sole evidence at a zero baseline (cumulative
      //   and episode totals then coincide). Unsupported cases stay in
      //   reconciliation, never erasing supported deltas.
      // - per-turn (verified 3.2.0, and an unqualified build read with
      //   assumed 3.2.0 semantics): the reported total is already this
      //   turn's delta, so it is attributed as episode spend at any
      //   baseline, flagged, with the split left null.
      // A cumulative observation advances the watermark's tracked total
      // either way, so a later turn cannot treat a post-spend baseline
      // as zero and re-charge the earlier cumulative total.
      if (source === "prompt-result" && reported.totalTokens !== null) {
        const reportedTotal = reported.totalTokens;
        const baselineIsZero =
          turnBaseline.inputTokens === 0 &&
          turnBaseline.outputTokens === 0 &&
          turnBaseline.cachedReadTokens === 0;
        const hasOtherEvidence =
          spendAttribution !== null ||
          observedMeta !== null ||
          observedTerminal !== null ||
          ambiguousSnapshots.length > 0;
        const perTurn = usageAssumedPerTurn || usageFormat === "per_turn_delta";
        let attributedTotal: number | null = null;
        let attributionReason: string | null = null;
        if (!hasOtherEvidence && perTurn) {
          attributedTotal = reportedTotal;
          attributionReason = `${delta.reason}; lone per-turn total attributed as episode spend, split unknown`;
        } else if (!hasOtherEvidence && !perTurn) {
          if (latestTotalTokens !== null) {
            if (reportedTotal >= latestTotalTokens) {
              attributedTotal = reportedTotal - latestTotalTokens;
              attributionReason = `${delta.reason}; lone cumulative total attributed as the change since the previous cumulative total, split unknown`;
            } else {
              attributionReason = `${delta.reason}; reported total moved below the previous cumulative total, retained separately and not attributed as episode spend`;
            }
          } else if (baselineIsZero) {
            attributedTotal = reportedTotal;
            attributionReason = `${delta.reason}; lone cumulative total attributed as episode spend at a zero baseline, split unknown`;
          }
        }
        const observation: UsageObservation = {
          raw: reported,
          baseline: { ...turnBaseline },
          attributed: attributedTotal !== null,
          reason:
            attributionReason ??
            `${delta.reason}; reported total retained separately, not attributed as episode spend`,
          ...(perTurn && usageAssumedPerTurn && attributedTotal !== null
            ? { interpretedAs: ASSUMED_PER_TURN_INTERPRETATION }
            : {}),
        };
        totalOnlyTerminal = observation;
        if (!perTurn) {
          latestTotalTokens = Math.max(latestTotalTokens ?? reportedTotal, reportedTotal);
          latestCumulative = {
            ...latestCumulative,
            totalTokens: latestTotalTokens,
          };
          if (options?.watermark) options.watermark.advance(latestCumulative);
        }
        if (attributedTotal !== null) {
          observedTerminal = observation;
          spendAttribution = {
            input: null,
            output: null,
            cacheRead: null,
            totalTokens: attributedTotal,
          };
          spendReason = observation.reason;
        }
        syncUsageReport();
      }
      return;
    }
    // Keep a tracked cumulative total fresh across ordinary cumulative
    // terminals: a reported total is itself cumulative evidence, and
    // when a total is already tracked the reported split counters
    // (input + output, the same sum `deltaUsage` reports as the
    // cumulative total) are its current value. Without this a later
    // total-only delta would be measured from a stale total and
    // re-charge the intervening split-counter spend.
    if (usageFormat === "cumulative") {
      if (finite(reported.totalTokens)) {
        latestTotalTokens = Math.max(latestTotalTokens ?? reported.totalTokens, reported.totalTokens);
      } else if (
        latestTotalTokens !== null &&
        !delta.ambiguous &&
        finite(corroboration.counters.inputTokens) &&
        finite(corroboration.counters.outputTokens)
      ) {
        latestTotalTokens = Math.max(
          latestTotalTokens,
          corroboration.counters.inputTokens + corroboration.counters.outputTokens,
        );
      }
    }
    latestCumulative = {
      ...delta.nextCumulative,
      ...(latestTotalTokens !== null ? { totalTokens: latestTotalTokens } : {}),
    };
    if (options?.watermark) options.watermark.advance(latestCumulative);
    const observation: UsageObservation = {
      raw: reported,
      baseline: { ...turnBaseline },
      ...(lifted ? { promptStart: { ...liftBaseline }, cooked: { ...corroboration.counters } } : {}),
      attributed:
        !delta.ambiguous &&
        (delta.input !== null || delta.output !== null || delta.cacheRead !== null),
      reason: delta.reason,
      ...(lifted && usageAssumedPerTurn
        ? { interpretedAs: ASSUMED_PER_TURN_INTERPRETATION }
        : {}),
      ...corroboration.observation,
    };
    if (source === "prompt-result") observedTerminal = observation;
    else observedMeta = observation;
    if (source === "usage_update._meta") {
      lastMetaCounters = delta.ambiguous ? null : reported;
    }
    if (delta.ambiguous) {
      ambiguousSnapshots.push({ source, ...observation });
      spendAttribution = null;
      spendReason = delta.reason;
    } else {
      spendAttribution = {
        input: delta.input,
        output: delta.output,
        cacheRead: delta.cacheRead,
        totalTokens: delta.totalTokens,
      };
      spendReason = null;
    }
    syncUsageReport();
  }

  function getUsageReport(): UsageReport {
    const attribution = spendAttribution;
    const estimated = estimateUsageCost();
    return {
      availability: attribution ? "reported" : "unavailable",
      spend: attribution
        ? {
            input: attribution.input,
            output: attribution.output,
            cacheRead: attribution.cacheRead,
            cacheWrite: null,
            total: attribution.totalTokens,
          }
        : null,
      contextTokens: lastStepUsed ?? null,
      contextSize: lastContextSize ?? null,
      costKnown,
      costBasis,
      estimatedCost:
        estimated && estimated.total !== null
          ? {
              input: estimated.input,
              output: estimated.output,
              cacheRead: estimated.cacheRead,
              // Matches core's record: the declared term is priced at 0.
              cacheWrite: VIBE_ZERO_RATED.includes("cacheWrite") ? 0 : estimated.cacheWrite,
              total: estimated.total,
            }
          : null,
    };
  }

  function start(): void {
    if (started) return;
    started = true;
    syncUsageReport();
    stream.push({ type: "start", partial: output });
  }

  function closeBlocks(): void {
    if (thinkingBlock) {
      stream.push({
        type: "thinking_end",
        contentIndex: thinkingBlock.index,
        content: thinkingBlock.text,
        partial: output,
      });
      thinkingBlock = undefined;
    }
    if (textBlock) {
      stream.push({
        type: "text_end",
        contentIndex: textBlock.index,
        content: textBlock.text,
        partial: output,
      });
      textBlock = undefined;
    }
  }

  function appendText(text: string): void {
    if (!text) return;
    start();
    if (thinkingBlock) {
      stream.push({
        type: "thinking_end",
        contentIndex: thinkingBlock.index,
        content: thinkingBlock.text,
        partial: output,
      });
      thinkingBlock = undefined;
    }
    if (!textBlock) {
      const index = output.content.length;
      output.content.push({ type: "text", text: "" } as TextContent);
      textBlock = { index, text: "" };
      stream.push({ type: "text_start", contentIndex: index, partial: output });
    }
    textBlock.text += text;
    (output.content[textBlock.index] as TextContent).text = textBlock.text;
    stream.push({
      type: "text_delta",
      contentIndex: textBlock.index,
      delta: text,
      partial: output,
    });
  }

  function appendThinking(text: string): void {
    if (!text) return;
    start();
    if (textBlock) {
      stream.push({
        type: "text_end",
        contentIndex: textBlock.index,
        content: textBlock.text,
        partial: output,
      });
      textBlock = undefined;
    }
    if (!thinkingBlock) {
      const index = output.content.length;
      output.content.push({ type: "thinking", thinking: "" } as ThinkingContent);
      thinkingBlock = { index, text: "" };
      stream.push({ type: "thinking_start", contentIndex: index, partial: output });
    }
    thinkingBlock.text += text;
    (output.content[thinkingBlock.index] as ThinkingContent).thinking = thinkingBlock.text;
    stream.push({
      type: "thinking_delta",
      contentIndex: thinkingBlock.index,
      delta: text,
      partial: output,
    });
  }

  function handleUpdate(update: any): void {
    if (!update || typeof update !== "object") return;
    if (isVibeCompactionUpdate(update)) {
      options?.onCompactionDetected?.(update);
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text" && typeof update.content.text === "string")
          appendText(update.content.text);
        syncUsageReport();
        return;
      case "agent_thought_chunk":
        if (update.content?.type === "text" && typeof update.content.text === "string")
          appendThinking(update.content.text);
        syncUsageReport();
        return;
      case "usage_update":
        // The transport emits each inference step's total token count (`used`)
        // before the prompt terminal. `lastStepUsed` is observed context
        // occupancy, not spend; the shared helper keeps it in Pi's
        // totalTokens and in transport.contextTokens while spend stays
        // separate. Availability stays "unavailable" until attributable
        // spend counters arrive.
        if (finite(update.used) && update.used > 0) {
          lastStepUsed = update.used;
        }
        if (finite(update.size) && update.size > 0) {
          lastContextSize = update.size;
        }
        if (update._meta && typeof update._meta === "object") {
          applyCumulativeSnapshot({
            inputTokens: update._meta.promptTokens,
            outputTokens: update._meta.completionTokens,
            cachedReadTokens: update._meta.cachedTokens,
          }, "usage_update._meta");
        }
        syncUsageReport();
        return;
      default:
        // user_message_chunk, tool_call, tool_call_update, plan,
        // available_commands_update, config_option_update, session_info_update:
        // transport state, never assistant content.
        syncUsageReport();
        return;
    }
  }

  function pushToolCall(call: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }): void {
    start();
    closeBlocks();
    const index = output.content.length;
    const toolCall: ToolCall = {
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: call.arguments as any,
    };
    output.content.push(toolCall);
    stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
    stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: output });
    output.stopReason = "toolUse";
  }

  function applyResult(
    result: AcpPromptResult,
    promptStartUsage?: CumulativeUsageSnapshot,
  ): void {
    start();
    // No finite spend counters in the terminal leaves the last attributed
    // snapshot and any observed context occupancy untouched.
    applyCumulativeSnapshot(result.usage, "prompt-result", promptStartUsage);
    const mapped = mapStopReason(result.stopReason);
    // A handoff already claimed this episode: the turn continues in Pi.
    if (output.stopReason !== "toolUse") {
      output.stopReason = mapped;
      if (mapped === "error") {
        if (result.stopReason === "max_turn_requests") {
          output.errorMessage =
            "Mistral Vibe stopped early: reached max_turn_requests limit (stopReason=max_turn_requests).";
        } else if (result.stopReason === "refusal") {
          output.errorMessage =
            "Mistral Vibe refused to complete the turn (stopReason=refusal).";
        } else {
          output.errorMessage = `Mistral Vibe returned unrecognized ACP stopReason: ${result.stopReason ?? "missing"}.`;
        }
      }
    }
    output.rawStopReason = result.stopReason;
    syncUsageReport();
  }

  function commitUsage(): CumulativeUsageSnapshot {
    if (options?.watermark) options.watermark.advance(latestCumulative);
    syncUsageReport();
    return { ...latestCumulative };
  }

  function appendMarker(text: string): void {
    appendText(`\n\n[mistral-vibe tether] ${text}`);
  }

  return {
    handleUpdate,
    pushToolCall,
    applyResult,
    appendMarker,
    finalizeBlocks: closeBlocks,
    getOutput: () => output,
    getCumulativeUsage: () => ({ ...latestCumulative }),
    getUsageReport,
    commitUsage,
    started: () => started,
  };
}
