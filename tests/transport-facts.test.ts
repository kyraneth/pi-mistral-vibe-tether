import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTetherUsage, registerTetherUsage, type TetherUsageInput } from "pi-tether-core/usage";
import { createEventBridge, createSessionUsageWatermark, PROVIDER_ID } from "../src/event-bridge.js";
import { MISTRAL_LIST_COSTS } from "../src/catalog.js";

/**
 * P2 shared accounting vectors through the real Vibe mapping boundary:
 * native ACP terminal frames -> event-bridge ingress -> normalized Pi
 * message, plus equivalent normalized inputs at the core pricing boundary
 * (journal turn + step recorder, trace on and off). Fixture rates are
 * synthetic USD-per-million facts, never production prices or quotas.
 */

const afterEachGlobals = () => {
  const global = globalThis as any;
  delete global[Symbol.for("flattrace.pi.pending")];
  delete global.__flattrace_pi;
};
afterEach(afterEachGlobals);

const RATES = { input: 2, output: 10, cacheRead: 1, cacheWrite: 1 } as const;
const PRICED = ["input", "output", "cacheRead", "cacheWrite"] as const;

type Counters = {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  totalTokens: number | null;
};

/** Price only evidenced rate/counter pairs; missing terms stay null. */
function pricedCost(counters: Counters, options: { total?: "sum" | null } = {}) {
  const parts = Object.fromEntries(
    PRICED.map((key) => [key, counters[key] === null ? null : (counters[key] as number) * RATES[key] / 1_000_000]),
  ) as Record<(typeof PRICED)[number], number | null>;
  const known = PRICED.some((key) => parts[key] !== null);
  const total =
    options.total === null || !known
      ? null
      : PRICED.reduce((sum, key) => sum + (parts[key] ?? 0), 0);
  return { ...parts, total, basis: "list-price-estimate" as const };
}

const knownTerms = (cost: Record<string, number | null>) =>
  PRICED.reduce((sum, key) => sum + (cost[key] ?? 0), 0);

const transport = (counters: Counters, cost?: TetherUsageInput["cost"], extra?: Partial<TetherUsageInput>): TetherUsageInput => ({
  ...counters,
  basis: "terminal",
  versionVerified: true,
  reason: null,
  ...(cost ? { cost } : {}),
  ...extra,
});

/* ------------------------------------------------------------------ */
/* Layer 1: native Vibe frames through the event bridge                */
/* ------------------------------------------------------------------ */

const MODEL_ID = "mistral-large-4-0";
const BRIDGE_MODEL: any = {
  id: MODEL_ID,
  provider: PROVIDER_ID,
  api: PROVIDER_ID,
  reasoning: true,
  contextWindow: 384_000,
  maxTokens: 262_144,
  costKnown: true,
  cost: { input: RATES.input, output: RATES.output, cacheRead: RATES.cacheRead, cacheWrite: RATES.cacheWrite },
};

function bridgeCase(usage: Record<string, unknown>) {
  const bridge = createEventBridge({ push: () => {} } as any, BRIDGE_MODEL, {
    usageFormat: "cumulative",
    agentVersion: "3.1.5",
  });
  bridge.applyResult({ stopReason: "end_turn", usage } as any);
  const message: any = bridge.getOutput();
  return { message, usage: message.usage, report: bridge.getUsageReport() };
}

describe("native Vibe frames: normalized slots through event-bridge ingress", () => {
  it("keeps evidenced counters and prices cache write at zero by declaration, not partial", () => {
    // Wire input includes cache: fresh 10 + cacheRead 3 = 13 reported.
    const { usage, report } = bridgeCase({ inputTokens: 13, outputTokens: 5, cachedReadTokens: 3, totalTokens: 18 });
    expect(usage).toMatchObject({ input: 10, output: 5, cacheRead: 3, cacheWrite: null, reasoning: null });
    expect(usage.transport.totalTokens).toBe(18);
    expect(usage.cost.input).toBeCloseTo(0.00002, 12);
    expect(usage.cost.output).toBeCloseTo(0.00005, 12);
    expect(usage.cost.cacheRead).toBeCloseTo(0.000003, 12);
    // Vibe never reports a cache-write counter and Mistral never charges
    // for cache writes: the tether declares the term zero-rated, so core
    // prices it at exactly 0 while the counter stays null.
    expect(usage.cost.cacheWrite).toBe(0);
    expect(usage.zeroRated).toEqual(["cacheWrite"]);
    expect(usage.cost.zeroRating).toEqual({ cacheWrite: "declared" });
    expect(usage.cost.total).toBeCloseTo(0.000073, 12);
    expect(usage.cost.partial).toBeUndefined();
    expect(usage.cost.basis).toBe("list-price-estimate");
    expect(usage.transport.reason ?? "").not.toMatch(/partial|cacheWrite/);
    expect(report.spend).toEqual({ input: 10, output: 5, cacheRead: 3, cacheWrite: null, total: 18 });
    expect(report.estimatedCost).toMatchObject({ cacheWrite: 0 });
    expect(report.estimatedCost?.total).toBeCloseTo(0.000073, 12);
  });

  it("keeps a missing output null and never invents it from the total", () => {
    const { usage, report } = bridgeCase({ inputTokens: 13, cachedReadTokens: 3, totalTokens: 18 });
    expect(usage.input).toBe(10);
    expect(usage.output).toBeNull();
    expect(usage.cacheRead).toBe(3);
    expect([usage.input, usage.output, usage.cacheRead]).not.toContain(7);
    expect(usage.transport.totalTokens).toBeNull();
    expect(usage.transport.reconciliation.terminal.raw).toMatchObject({ totalTokens: 18, outputTokens: null });
    expect(usage.cost.output).toBeNull();
    expect(usage.cost.total).toBeCloseTo(0.000023, 12);
    expect(knownTerms(usage.cost)).toBeCloseTo(0.000023, 12);
    expect(usage.cost.partial).toBe(true);
    expect(usage.cost.cacheWrite).toBe(0);
    expect(usage.transport.reason).toMatch(/missing counters or rates for output(;|$)/);
    expect(usage.transport.reason).not.toMatch(/cacheWrite/);
    expect(report.estimatedCost).toBeNull();
  });

  it("keeps a missing input null and never invents it from the total", () => {
    const { usage } = bridgeCase({ outputTokens: 5, cachedReadTokens: 3, totalTokens: 18 });
    expect(usage.input).toBeNull();
    expect(usage.output).toBe(5);
    expect(usage.cacheRead).toBe(3);
    expect([usage.input, usage.output, usage.cacheRead]).not.toContain(7);
    expect(usage.transport.totalTokens).toBeNull();
    expect(usage.cost.input).toBeNull();
    expect(usage.cost.total).toBeCloseTo(0.000053, 12);
    expect(usage.cost.partial).toBe(true);
    expect(usage.cost.cacheWrite).toBe(0);
    expect(usage.transport.reason).toMatch(/missing counters or rates for input(;|$)/);
    expect(usage.transport.reason).not.toMatch(/cacheWrite/);
  });

  it("preserves the reported raw total when the wire omits it, proven sum only with all operands", () => {
    const { usage } = bridgeCase({ inputTokens: 13, outputTokens: 5, cachedReadTokens: 3 });
    expect(usage.transport.reconciliation.terminal.raw.totalTokens).toBeNull();
    // All operands present under the qualified cumulative convention, so
    // the normalized total is their proven sum, not an inference.
    expect(usage.transport.totalTokens).toBe(18);
    expect(usage.cost.total).toBeCloseTo(0.000073, 12);
  });

  it("does not invent fresh input when cache read is omitted", () => {
    const { usage } = bridgeCase({ inputTokens: 13, outputTokens: 5, totalTokens: 18 });
    // Fresh input is total-input minus cache-read; without the cache term
    // it cannot be split, so it stays null rather than becoming 13 or 10.
    expect(usage.input).toBeNull();
    expect(usage.output).toBe(5);
    expect(usage.cacheRead).toBeNull();
    expect(usage.transport.totalTokens).toBeNull();
    expect(usage.cost.input).toBeNull();
    expect(usage.cost.cacheRead).toBeNull();
    expect(usage.cost.total).toBeCloseTo(0.00005, 12);
    expect(usage.cost.partial).toBe(true);
  });

  it("retains a lone reported total and prices nothing from it", () => {
    const { usage, report } = bridgeCase({ totalTokens: 88 });
    expect(usage.input).toBeNull();
    expect(usage.output).toBeNull();
    expect(usage.cacheRead).toBeNull();
    expect(usage.cacheWrite).toBeNull();
    expect(usage.reasoning).toBeNull();
    expect(usage.transport.totalTokens).toBe(88);
    // The declaration prices only its own term; it never makes a cost.
    expect(usage.cost).toMatchObject({
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: 0,
      total: null,
      basis: "unavailable",
      zeroRating: { cacheWrite: "declared" },
    });
    expect(report.spend).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null, total: 88 });
    expect(report.estimatedCost).toBeNull();
  });

  it("does not let a total-only terminal erase supported deltas or become episode spend", () => {
    const bridge = createEventBridge({ push: () => {} } as any, BRIDGE_MODEL, {
      usageFormat: "cumulative",
      agentVersion: "3.1.5",
      previousUsage: { inputTokens: 50, outputTokens: 20, cachedReadTokens: 0 },
    });
    bridge.handleUpdate({
      sessionUpdate: "usage_update",
      _meta: { promptTokens: 63, completionTokens: 25, cachedTokens: 3 },
    });
    expect(bridge.getUsageReport().spend).toEqual({
      input: 10,
      output: 5,
      cacheRead: 3,
      cacheWrite: null,
      total: 18,
    });
    bridge.applyResult({ stopReason: "end_turn", usage: { totalTokens: 88 } } as any);
    // The terminal's 88 is a session-cumulative snapshot, not this episode's
    // spend: the supported (10, 5, 3; total 18) delta and its price stand,
    // and the raw terminal is kept separately as evidence.
    expect(bridge.getUsageReport().spend).toEqual({
      input: 10,
      output: 5,
      cacheRead: 3,
      cacheWrite: null,
      total: 18,
    });
    expect(bridge.getUsageReport().estimatedCost?.total).toBeCloseTo(0.000073, 12);
    const usage: any = bridge.getOutput().usage;
    expect(usage.transport.totalTokens).toBe(18);
    expect(usage.transport.reconciliation.totalOnlyTerminal.raw).toMatchObject({ totalTokens: 88 });
    expect(usage.transport.reconciliation.meta.raw).toMatchObject({
      inputTokens: 63,
      outputTokens: 25,
      cachedReadTokens: 3,
    });
  });

  it("does not double-count a cumulative total-only series sharing one watermark", () => {
    const watermark = createSessionUsageWatermark();
    const turns = [88, 100].map((totalTokens) => {
      const bridge = createEventBridge({ push: () => {} } as any, BRIDGE_MODEL, {
        usageFormat: "cumulative",
        agentVersion: "3.1.5",
        watermark,
      });
      bridge.applyResult({ stopReason: "end_turn", usage: { totalTokens } });
      bridge.commitUsage();
      return bridge;
    });
    // Cumulative 100 overall: turn 1 spends 88 and turn 2 spends only the
    // change since that tracked cumulative total (12), never 88 + 100.
    expect(turns[0]!.getUsageReport().spend).toEqual({
      input: null, output: null, cacheRead: null, cacheWrite: null, total: 88,
    });
    expect((turns[0]!.getOutput() as any).usage.transport.totalTokens).toBe(88);
    expect(turns[1]!.getUsageReport().spend).toEqual({
      input: null, output: null, cacheRead: null, cacheWrite: null, total: 12,
    });
    expect((turns[1]!.getOutput() as any).usage.transport.totalTokens).toBe(12);
    expect((turns[1]!.getOutput() as any).usage.transport.reason).toContain("lone cumulative total");
    expect(watermark.current()).toMatchObject({ totalTokens: 100 });
  });

  it("keeps the tracked cumulative total fresh across an ordinary counters turn", () => {
    const watermark = createSessionUsageWatermark();
    const opener = () =>
      createEventBridge({ push: () => {} } as any, BRIDGE_MODEL, {
        usageFormat: "cumulative",
        agentVersion: "3.1.5",
        watermark,
      });
    const first = opener();
    first.applyResult({ stopReason: "end_turn", usage: { totalTokens: 88 } });
    first.commitUsage();
    const counters = opener();
    counters.applyResult({
      stopReason: "end_turn",
      usage: { inputTokens: 150, outputTokens: 30, cachedReadTokens: 0 },
    });
    counters.commitUsage();
    const third = opener();
    third.applyResult({ stopReason: "end_turn", usage: { totalTokens: 250 } });
    third.commitUsage();
    // The counters turn moved the cumulative total to 150 + 30 = 180, so
    // the final total-only turn spends only 250 - 180, not 250 - 88.
    expect(third.getUsageReport().spend?.total).toBe(70);
    expect(watermark.current()).toMatchObject({ totalTokens: 250 });
  });

  it("keeps a lone per-turn total at a non-zero baseline as flagged unpriced spend", () => {
    const bridge = createEventBridge({ push: () => {} } as any, BRIDGE_MODEL, {
      usageFormat: "per_turn_delta",
      agentVersion: "3.2.0",
      previousUsage: { inputTokens: 50, outputTokens: 20, cachedReadTokens: 0 },
    });
    bridge.applyResult({ stopReason: "end_turn", usage: { totalTokens: 88 } });
    // Already a per-turn delta under 3.2.0 semantics: attributed as this
    // turn's spend and kept in transport.totalTokens, split null and
    // unpriced — flagged, never withheld.
    expect(bridge.getUsageReport().spend).toEqual({
      input: null, output: null, cacheRead: null, cacheWrite: null, total: 88,
    });
    expect(bridge.getUsageReport().estimatedCost).toBeNull();
    const usage: any = bridge.getOutput().usage;
    expect(usage.transport.totalTokens).toBe(88);
    expect(usage.transport.reason).toContain("lone per-turn total");
    expect(usage.cost.total).toBeNull();
    expect(usage.transport.reconciliation.totalOnlyTerminal.raw).toMatchObject({ totalTokens: 88 });
  });

  it("prices a live-shaped Vibe 3.2.7 DeepSeek turn completely, never partial on cacheWrite", () => {
    // Counters from the 2026-12-20 live proof (p6a-5) on Vibe 3.2.7, priced
    // at the real catalog rates, whose cacheWrite rate is Mistral's published
    // zero. Without the zeroRated declaration core flags every such turn
    // "partial (lower bound): missing counters or rates for cacheWrite".
    const rates = MISTRAL_LIST_COSTS["deepseek-v4-1-flash-1017"]!;
    const bridge = createEventBridge({ push: () => {} } as any, {
      ...BRIDGE_MODEL, id: "deepseek-v4-1-flash-1017", cost: { ...rates },
    }, { usageFormat: "per_turn_delta", agentVersion: "3.2.7" });
    bridge.applyResult({ stopReason: "end_turn", usage: { inputTokens: 5257, outputTokens: 5, cachedReadTokens: 384, totalTokens: 5262 } } as any);
    const usage: any = bridge.getOutput().usage;
    expect(usage).toMatchObject({ input: 4873, output: 5, cacheRead: 384, cacheWrite: null });
    expect(usage.transport.versionVerified).toBe(true);
    expect(usage.cost).toMatchObject({ cacheWrite: 0, basis: "list-price-estimate", zeroRating: { cacheWrite: "declared" } });
    expect(usage.cost.partial).toBeUndefined();
    expect(usage.cost.total).toBeCloseTo(0.001470588, 12);
    expect(usage.transport.reason ?? "").not.toMatch(/partial|cacheWrite/);
  });

  it("keeps explicitly reported all-zero counters as zero terms", () => {
    const { usage } = bridgeCase({ inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0 });
    expect(usage).toMatchObject({ input: 0, output: 0, cacheRead: 0 });
    expect(usage.transport.totalTokens).toBe(0);
    expect(usage.cost.input).toBe(0);
    expect(usage.cost.output).toBe(0);
    expect(usage.cost.cacheRead).toBe(0);
    expect(usage.cost.total).toBe(0);
    expect(usage.cost.basis).toBe("list-price-estimate");
  });

  it("allows a flagged partial estimate from a lone fresh input", () => {
    const { usage } = bridgeCase({ inputTokens: 123, cachedReadTokens: 0 });
    expect(usage.input).toBe(123);
    expect(usage.output).toBeNull();
    expect(usage.cacheRead).toBe(0);
    expect(usage.cost.input).toBeCloseTo(0.000246, 12);
    expect(usage.cost.total).toBeCloseTo(0.000246, 12);
    expect(usage.cost.partial).toBe(true);
    expect(usage.cost.basis).toBe("list-price-estimate");
  });
});

/* ------------------------------------------------------------------ */
/* Layer 2: equivalent normalized inputs at the core pricing boundary  */
/* ------------------------------------------------------------------ */

function createTrace() {
  const emitted: { event: string; data: any; options: any }[] = [];
  const emit = vi.fn((event: string, data: any, options: any) => {
    emitted.push({ event, data, options });
    return "written";
  });
  const handle = { run: (fn: () => unknown) => fn(), emit, finish: vi.fn(() => "written") };
  const sink = { begin: vi.fn(() => handle), emit, openEpisode: vi.fn(() => ({ end: vi.fn(() => "written") })) };
  const api = { capture: vi.fn(() => sink) };
  return { emitted, api, sink, handle, emit };
}
type Trace = ReturnType<typeof createTrace>;

function createHarness(trace?: Trace) {
  const hooks = new Map<string, ((event: any, ctx?: any) => void)[]>();
  const appendEntry = vi.fn();
  const events = {
    emit: vi.fn((name: string, payload: any) => {
      if (trace && name === "flattrace-pi/v1:provider") payload.offer(trace.api);
    }),
    on: vi.fn(),
  };
  const pi: any = {
    appendEntry,
    on: (name: string, handler: (event: any, ctx?: any) => void) => {
      const handlers = hooks.get(name) ?? [];
      handlers.push(handler);
      hooks.set(name, handlers);
    },
    events,
    registerProvider: vi.fn(),
    registerCommand: vi.fn(),
    registerTool: vi.fn(),
  };
  const state = { sessionId: "session", leaf: "prompt", branch: [{ id: "prompt" }] as unknown[], file: "session-file.jsonl" };
  const ctx = {
    sessionManager: {
      getSessionId: () => state.sessionId,
      getLeafId: () => state.leaf,
      getBranch: () => state.branch,
      getEntries: () => state.branch,
      getSessionFile: () => state.file,
    },
  };
  const registration = registerTetherUsage(pi, PROVIDER_ID);
  const fire = (event: string, data: any = {}) => {
    for (const handler of hooks.get(event) ?? []) handler(data, ctx);
  };
  const usageEntries = () => appendEntry.mock.calls.filter(([type]) => type === "pi-tether-core:usage/v1");
  return { pi, appendEntry, state, ctx, fire, registration, usageEntries, ...registration };
}

function journalTurn(input: TetherUsageInput, trace?: Trace) {
  if (trace) (globalThis as any).__flattrace_pi = { registerVocabulary: vi.fn(), emitPoint: vi.fn() };
  const harness = createHarness(trace);
  harness.fire("session_start");
  harness.fire("turn_start", { turnIndex: 1, timestamp: 100 });
  const message: any = { role: "assistant", provider: PROVIDER_ID, model: MODEL_ID, usage: undefined };
  applyTetherUsage(message, input);
  harness.fire("message_end", { message });
  harness.fire("turn_end", { message, messageEntryId: "reply" });
  expect(harness.usageEntries()).toHaveLength(1);
  return { row: harness.usageEntries()[0][1], message, ...harness };
}

const FULL: Counters = { input: 10, output: 5, cacheRead: 3, cacheWrite: 0, reasoning: 2, totalTokens: 18 };

describe("shared accounting vectors at the core pricing boundary", () => {
  it("prices the complete vector exactly, with no partial flag", () => {
    const { row, message } = journalTurn(transport(FULL, pricedCost(FULL)));
    expect(row).toMatchObject(FULL);
    expect(message.usage).toMatchObject({ ...FULL, availability: "reported" });
    expect(row.cost.total).toBeCloseTo(0.000073, 12);
    expect(row.cost.partial).toBeUndefined();
    expect(row.cost.basis).toBe("list-price-estimate");
    expect(row.cost.totalFromProvider).toBe(false);
    expect(row.reason ?? "").not.toMatch(/partial/);
  });

  it("removing output keeps it null (never 7) and flags the lower-bound total", () => {
    const counters: Counters = { ...FULL, output: null };
    const { row } = journalTurn(transport(counters, pricedCost(counters)));
    expect(row.output).toBeNull();
    expect([row.input, row.output, row.cacheRead, row.cacheWrite, row.reasoning]).not.toContain(7);
    expect(row.cost.output).toBeNull();
    expect(row.cost.total).toBeCloseTo(0.000023, 12);
    expect(row.cost.partial).toBe(true);
    expect(row.reason).toMatch(/list price is partial \(lower bound\): missing counters or rates for output/);
  });

  it("removing input keeps it null (never 7) and flags the lower-bound total", () => {
    const counters: Counters = { ...FULL, input: null };
    const { row } = journalTurn(transport(counters, pricedCost(counters)));
    expect(row.input).toBeNull();
    expect([row.input, row.output, row.cacheRead, row.cacheWrite, row.reasoning]).not.toContain(7);
    expect(row.cost.input).toBeNull();
    expect(row.cost.total).toBeCloseTo(0.000053, 12);
    expect(row.cost.partial).toBe(true);
    expect(row.reason).toMatch(/missing counters or rates for input/);
  });

  it("does not infer a counter total when the observation omitted it", () => {
    const counters: Counters = { ...FULL, totalTokens: null };
    const reconciliation = { interpretation: "missing-total", raw: { total: null }, converted: { total: null } };
    const { row } = journalTurn({
      ...transport(counters, pricedCost(counters, { total: null })),
      reconciliation,
    });
    expect(row.totalTokens).toBeNull();
    expect(row.input).toBe(10);
    // Every priced counter is present, so the cost total is complete (not
    // a lower bound) even though the token total was not reported.
    expect(row.cost.total).toBeCloseTo(0.000073, 12);
    expect(row.cost.partial).toBeUndefined();
    expect(row.reconciliation).toEqual(reconciliation);
  });

  it("does not infer a cache read from the reported total", () => {
    const counters: Counters = { ...FULL, cacheRead: null };
    const { row } = journalTurn(transport(counters, pricedCost(counters)));
    expect(row.cacheRead).toBeNull();
    expect(row.totalTokens).toBe(18);
    expect(row.cacheRead).not.toBe(1);
    expect(row.cost.cacheRead).toBeNull();
    expect(row.cost.total).toBeCloseTo(0.00007, 12);
    expect(row.cost.partial).toBe(true);
    expect(row.reason).toMatch(/missing counters or rates for cacheRead/);
  });

  it("retains only a reported total and never estimates from it", () => {
    const counters: Counters = { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, totalTokens: 88 };
    const { row } = journalTurn(transport(counters));
    expect(row.totalTokens).toBe(88);
    expect(row.input).toBeNull();
    expect(row.reasoning).toBeNull();
    expect(row.cost).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null, total: null, basis: "unavailable" });
  });

  it("retains only reported reasoning and never estimates from it", () => {
    const counters: Counters = { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: 2, totalTokens: null };
    const { row } = journalTurn(transport(counters));
    expect(row.reasoning).toBe(2);
    expect(row.cost).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null, total: null, basis: "unavailable" });
  });

  it("keeps explicitly reported all-zero priced counters as an exact zero estimate", () => {
    const counters: Counters = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 };
    const { row } = journalTurn(transport(counters, pricedCost(counters)));
    expect(row).toMatchObject(counters);
    expect(row.cost.total).toBe(0);
    expect(row.cost.partial).toBeUndefined();
    expect(row.cost.basis).toBe("list-price-estimate");
  });

  it("keeps an independent provider-reported zero without counters", () => {
    const { row } = journalTurn({
      basis: "terminal",
      versionVerified: null,
      reason: null,
      cost: { input: null, output: null, cacheRead: null, cacheWrite: null, total: 0, basis: "provider-reported" },
    });
    expect(row.input).toBeNull();
    expect(row.cost).toEqual({
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      total: 0,
      basis: "provider-reported",
      totalFromProvider: true,
    });
  });

  it("allows a flagged partial estimate from a lone priceable input", () => {
    const counters: Counters = { input: 123, output: null, cacheRead: null, cacheWrite: null, reasoning: null, totalTokens: null };
    const { row } = journalTurn(transport(counters, pricedCost(counters, { total: null })));
    expect(row.input).toBe(123);
    expect(row.cost.input).toBeCloseTo(0.000246, 12);
    expect(row.cost.total).toBeCloseTo(0.000246, 12);
    expect(row.cost.partial).toBe(true);
    expect(row.cost.basis).toBe("list-price-estimate");
    expect(row.reason).toMatch(/missing counters or rates for output, cacheRead, cacheWrite/);
  });

  it("rejects a declared list estimate with no priceable counter instead of zero", () => {
    const { row } = journalTurn({
      basis: "terminal",
      versionVerified: true,
      reason: null,
      totalTokens: 18,
      cost: { input: null, output: null, cacheRead: null, cacheWrite: null, total: 0, basis: "list-price-estimate" },
    });
    expect(row.cost.total).toBeNull();
    expect(row.cost.basis).toBe("unavailable");
    expect(row.reason).toMatch(/list price was not estimated/);
  });

  it("preserves reconciliation nulls verbatim", () => {
    const counters: Counters = { ...FULL, output: null };
    const reconciliation = { raw: { output: null, total: 18 }, converted: { output: null } };
    const { row } = journalTurn({ ...transport(counters, pricedCost(counters)), reconciliation });
    expect(row.reconciliation).toEqual(reconciliation);
  });
});

describe("journal and trace equivalence", () => {
  it("journals identical rows with the recorder on and off, emitting once when on", () => {
    const counters: Counters = { ...FULL, output: null };
    const off = journalTurn(transport(counters, pricedCost(counters)));
    const trace = createTrace();
    const on = journalTurn(transport(counters, pricedCost(counters)), trace);
    expect(on.row).toEqual(off.row);
    const points = trace.emitted.filter((entry) => entry.event === "tether.usage");
    expect(points).toHaveLength(1);
    expect(points[0]!.data).toMatchObject({ input: 10, output: null, cacheRead: 3 });
  });

  it("journals a bridge-produced message identically with trace on and off", () => {
    const bridge = bridgeCase({ inputTokens: 13, outputTokens: 5, cachedReadTokens: 3, totalTokens: 18 });
    const run = (trace?: Trace) => {
      if (trace) (globalThis as any).__flattrace_pi = { registerVocabulary: vi.fn(), emitPoint: vi.fn() };
      const harness = createHarness(trace);
      harness.fire("session_start");
      harness.fire("turn_start", { turnIndex: 1, timestamp: 100 });
      const message = JSON.parse(JSON.stringify(bridge.message));
      harness.fire("message_end", { message });
      harness.fire("turn_end", { message, messageEntryId: "reply" });
      expect(harness.usageEntries()).toHaveLength(1);
      return harness.usageEntries()[0][1];
    };
    const offRow = run();
    const trace = createTrace();
    const onRow = run(trace);
    expect(onRow).toEqual(offRow);
    expect(trace.emitted.filter((entry) => entry.event === "tether.usage")).toHaveLength(1);
  });
});

describe("step recorder acceptance threaded per row", () => {
  function started() {
    const harness = createHarness(undefined);
    harness.fire("session_start");
    harness.fire("turn_start", { turnIndex: 0, timestamp: 100 });
    return harness;
  }

  const stepFor = (idx: number, counters: Counters) => ({
    idx,
    timestamp: null,
    model: MODEL_ID,
    ...counters,
    cost: pricedCost(counters),
    basis: "step",
    versionVerified: true as const,
    reason: null,
    source: { conversation: "vendor-fake" },
  });

  it("accepts each vector row as a step with its counters and cost intact", () => {
    const harness = started();
    const record = harness.registration.captureStepRecorder();
    const rows: Counters[] = [
      FULL,
      { ...FULL, output: null },
      { ...FULL, input: null },
    ];
    rows.forEach((counters, idx) => {
      const result: any = record(stepFor(idx, counters) as any);
      expect(result.acceptance).toBe("accepted");
      // A void append is acceptance in memory, not persisted proof.
      expect(result.coverage.journal).not.toBe("recorded");
    });
    const steps = harness.usageEntries().map(([, data]) => data).filter((data) => data.scope === "step");
    expect(steps).toHaveLength(3);
    expect(steps[0]).toMatchObject({ input: 10, output: 5, cacheRead: 3 });
    expect(steps[1].output).toBeNull();
    expect(steps[1].cost.total).toBeCloseTo(0.000023, 12);
    expect(steps[1].cost.partial).toBe(true);
    expect(steps[2].input).toBeNull();
    expect(steps[2].cost.total).toBeCloseTo(0.000053, 12);
  });

  it("continues siblings after a failed second append and never replays the accepted first step", () => {
    const harness = started();
    harness.appendEntry.mockImplementation((_type: string, data: any) => {
      if (data?.idx === 1) throw new Error("journal append failed");
    });
    const record = harness.registration.captureStepRecorder();
    const results: any[] = [record(stepFor(0, FULL) as any), record(stepFor(1, FULL) as any), record(stepFor(2, FULL) as any)];
    expect(results.map((r) => r.acceptance)).toEqual(["accepted", "unknown", "accepted"]);
    const idx0Calls = () => harness.appendEntry.mock.calls.filter(([, data]) => (data as any)?.idx === 0).length;
    expect(idx0Calls()).toBe(1);

    // Retirement: shutdown drops the owner; a fresh recorder rejects and
    // the accepted first step is not replayed.
    harness.fire("session_shutdown");
    const after = harness.registration.captureStepRecorder();
    const late: any = after(stepFor(0, FULL) as any);
    expect(late.acceptance).toBe("rejected");
    expect(idx0Calls()).toBe(1);
  });

  it("still attempts the second row when the first append fails", () => {
    const harness = started();
    harness.appendEntry.mockImplementation((_type: string, data: any) => {
      if (data?.idx === 0) throw new Error("journal append failed");
    });
    const record = harness.registration.captureStepRecorder();
    const first: any = record(stepFor(0, FULL) as any);
    const second: any = record(stepFor(1, FULL) as any);
    expect(first.acceptance).toBe("unknown");
    expect(second.acceptance).toBe("accepted");
    expect(harness.appendEntry.mock.calls.map(([, data]) => (data as any)?.idx)).toEqual([0, 1]);
  });
});
