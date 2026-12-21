import { describe, expect, it } from "vitest";
import extensionDefault from "../index.js";
import { createEventBridge, PROVIDER_ID } from "../src/event-bridge.js";

const MODEL: any = {
  id: "mistral-large-4-0",
  provider: PROVIDER_ID,
  api: PROVIDER_ID,
  reasoning: true,
  contextWindow: 384_000,
  maxTokens: 262_144,
  cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0.07 },
};

function fakeExtensionHost() {
  const handlers = new Map<string, any[]>();
  const appended: Array<{ type: string; data: any }> = [];
  const pi: any = {
    on: (event: string, handler: any) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(handler);
    },
    registerProvider: () => {},
    registerCommand: () => {},
    registerEntryRenderer: () => {},
    appendEntry: (type: string, data: any) => appended.push({ type, data }),
  };
  return { pi, handlers, appended };
}

async function dispatch(
  handlers: Map<string, any[]>,
  name: string,
  event: any,
  ctx: any,
): Promise<void> {
  for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
}

describe("normalized transport usage at the extension boundary", () => {
  it("journals an unqualified build's counters as assumed 3.2.0 per-turn deltas and keeps the true wire values", async () => {
    const { pi, handlers, appended } = fakeExtensionHost();
    await extensionDefault(pi);

    const sessionManager = {
      getSessionId: () => "pi-session-usage",
      getLeafId: () => "leaf-before-turn",
      // pi-tether-core 0.1.5 appends only while the pinned turn is still on
      // the owning session's current branch, as Pi's session manager reports.
      getSessionFile: () => undefined,
      getBranch: () => [{ type: "message", id: "leaf-before-turn" }],
      getEntries: () => [],
    };
    const ctx: any = {
      hasUI: false,
      ui: { notify: () => {} },
      sessionManager,
      model: { provider: PROVIDER_ID },
    };

    await dispatch(
      handlers,
      "session_start",
      { type: "session_start", model: { provider: PROVIDER_ID } },
      ctx,
    );
    await dispatch(
      handlers,
      "turn_start",
      { turnIndex: 4, timestamp: 1_700_000_000_000 },
      ctx,
    );

    const bridge = createEventBridge({ push: () => {} } as any, MODEL, {
      usageFormat: "unknown",
      agentVersion: "9.9.9-unverified",
    });
    bridge.applyResult({
      stopReason: "end_turn",
      usage: { inputTokens: 1_200, outputTokens: 80, cachedReadTokens: 300 },
    });
    const message: any = bridge.getOutput();

    // Never withheld: the counters are attributed with the newest qualified
    // semantics and the assumption is flagged in the record.
    expect(message.usage.input).toBe(900);
    expect(message.usage.output).toBe(80);
    expect(message.usage.cacheRead).toBe(300);
    expect(message.usage.cacheWrite).toBeNull();
    expect(message.usage.totalTokens).toBe(1_280);
    expect(message.usage.cost.basis).toBe("list-price-estimate");
    expect((message.usage.cost as any).totalFromProvider).toBe(false);
    expect(message.usage.cost.total).toBeGreaterThan(0);
    expect(message.usage.transport).toMatchObject({
      basis: "vibe-acp-terminal",
      versionVerified: false,
      reason: expect.stringContaining("unverified"),
      reconciliation: {
        usageFormat: "unknown",
        interpretation: "assumed-per-turn-delta-as-3.2.0",
        terminal: {
          raw: { inputTokens: 1_200, outputTokens: 80, cachedReadTokens: 300 },
          promptStart: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 },
          cooked: { inputTokens: 1_200, outputTokens: 80, cachedReadTokens: 300 },
          attributed: true,
          interpretedAs: "assumed-per-turn-delta-as-3.2.0",
        },
      },
    });
    expect(message.usage.transport.reason).toContain("3.2.0 arithmetic");
    expect(bridge.getUsageReport()).toMatchObject({
      availability: "reported",
      spend: { input: 900, output: 80, cacheRead: 300, cacheWrite: null, total: 1_280 },
    });
    expect(bridge.getUsageReport().estimatedCost?.total).toBeGreaterThan(0);

    await dispatch(handlers, "message_end", { message }, ctx);
    await dispatch(handlers, "turn_end", { message, messageEntryId: "assistant-entry-1" }, ctx);

    const records = appended.filter((entry) => entry.type === "pi-tether-core:usage/v1");
    expect(records).toHaveLength(1);
    const record = records[0]!.data;
    expect(record).toMatchObject({
      scope: "turn",
      sessionId: "pi-session-usage",
      messageEntryId: "assistant-entry-1",
      provider: PROVIDER_ID,
      model: "mistral-large-4-0",
      input: 900,
      output: 80,
      cacheRead: 300,
      cacheWrite: null,
      basis: "vibe-acp-terminal",
      versionVerified: false,
      cost: { basis: "list-price-estimate", totalFromProvider: false },
    });
    expect(record.turn).toMatchObject({
      index: 4,
      timestamp: 1_700_000_000_000,
      parentEntryId: "leaf-before-turn",
    });
    expect(record.reason).toContain("unverified");
    expect(record.reason).toContain("3.2.0 arithmetic");
    expect(record.cost.total).toBeGreaterThan(0);
    expect(record.reconciliation.interpretation).toBe("assumed-per-turn-delta-as-3.2.0");
    // The normalized record keeps the transport's true wire counters.
    expect(record.reconciliation.terminal.raw).toMatchObject({
      inputTokens: 1_200,
      outputTokens: 80,
      cachedReadTokens: 300,
    });
    expect(record.reconciliation.terminal.attributed).toBe(true);
  });

  it("does not inflate when an unqualified terminal and a cumulative _meta snapshot cover the same episode", () => {
    const bridge = createEventBridge({ push: () => {} } as any, MODEL, {
      usageFormat: "unknown",
      agentVersion: "3.2.1-unverified",
      previousUsage: { inputTokens: 1_000, outputTokens: 200, cachedReadTokens: 400 },
    });
    bridge.handleUpdate({
      sessionUpdate: "usage_update",
      _meta: { promptTokens: 1_500, completionTokens: 260, cachedTokens: 700 },
    });
    // The _meta frame attributes the first step; the terminal below must
    // replace it with the whole-prompt reading, never add to it.
    expect(bridge.getUsageReport().spend).toEqual({
      input: 200,
      output: 60,
      cacheRead: 300,
      cacheWrite: null,
      total: 560,
    });

    bridge.applyResult(
      {
        stopReason: "end_turn",
        // Per-turn delta on the unqualified build: cooked to 2100/330/1300.
        usage: { inputTokens: 1_100, outputTokens: 130, cachedReadTokens: 900 },
      },
      { inputTokens: 1_000, outputTokens: 200, cachedReadTokens: 400 },
    );
    expect(bridge.getUsageReport().spend).toEqual({
      input: 200,
      output: 130,
      cacheRead: 900,
      cacheWrite: null,
      total: 1_230,
    });
    const reconciliation: any = (bridge.getOutput() as any).usage.transport.reconciliation;
    // Both observations are kept, each in its own space, and neither is summed.
    expect(reconciliation.meta.raw).toMatchObject({
      inputTokens: 1_500,
      outputTokens: 260,
      cachedReadTokens: 700,
    });
    expect(reconciliation.terminal.raw).toMatchObject({
      inputTokens: 1_100,
      outputTokens: 130,
      cachedReadTokens: 900,
    });
    expect(reconciliation.terminal.cooked).toMatchObject({
      inputTokens: 2_100,
      outputTokens: 330,
      cachedReadTokens: 1_300,
    });
    expect(reconciliation.terminal.promptStart).toEqual({
      inputTokens: 1_000,
      outputTokens: 200,
      cachedReadTokens: 400,
    });
    expect(reconciliation.interpretation).toBe("assumed-per-turn-delta-as-3.2.0");
    // A conflicting snapshot is not grafted onto the terminal.
    expect(reconciliation.terminal.corroborated).toBeUndefined();
  });

  it("leaves a counter the unqualified terminal genuinely did not report null", () => {
    const bridge = createEventBridge({ push: () => {} } as any, MODEL, {
      usageFormat: "unknown",
      agentVersion: "9.9.9-unverified",
    });
    bridge.applyResult({ stopReason: "end_turn", usage: { outputTokens: 80 } });
    const message: any = bridge.getOutput();
    expect(message.usage.output).toBe(80);
    expect(message.usage.input).toBeNull();
    expect(message.usage.cacheRead).toBeNull();
    expect(message.usage.cacheWrite).toBeNull();
    expect(message.usage.transport.reconciliation.terminal.raw).toMatchObject({
      inputTokens: null,
      outputTokens: 80,
      cachedReadTokens: null,
    });
    expect(message.usage.transport.reconciliation.terminal.cooked).toMatchObject({
      inputTokens: null,
      outputTokens: 80,
      cachedReadTokens: null,
    });
  });

  it("attributes only the counters a verified cumulative terminal actually reported", () => {
    const bridge = createEventBridge({ push: () => {} } as any, MODEL, {
      usageFormat: "cumulative",
      agentVersion: "3.1.5",
    });
    bridge.applyResult({
      stopReason: "end_turn",
      usage: { outputTokens: 80 },
    });
    const usage: any = bridge.getOutput().usage;
    expect(usage.output).toBe(80);
    expect(usage.input).toBeNull();
    expect(usage.cacheRead).toBeNull();
    expect(usage.cacheWrite).toBeNull();
    expect(usage.transport).toMatchObject({
      basis: "vibe-acp-terminal",
      versionVerified: true,
      reason: expect.stringContaining("not reported"),
    });
    expect(bridge.getUsageReport().spend).toEqual({
      input: null,
      output: 80,
      cacheRead: null,
      cacheWrite: null,
      total: null,
    });
    // Unreported counters stay null and are never priced as zero; the total
    // is the known lower bound, flagged partial with the missing terms named.
    // Cache write is zero-rated by declaration, so it is priced, not missing.
    expect(usage.cost).toMatchObject({ input: null, cacheRead: null, cacheWrite: 0, partial: true });
    expect(usage.transport.reason).not.toMatch(/rates for [^;]*cacheWrite/);
    expect(usage.cost.total).toBe(usage.cost.output);
    expect(usage.cost.total).toBeGreaterThan(0);
    expect(usage.transport.reason).toContain("lower bound");
  });

  it("preserves a backward cumulative snapshot as evidence instead of zero or whole-session spend", () => {
    const bridge = createEventBridge({ push: () => {} } as any, MODEL, {
      usageFormat: "cumulative",
      agentVersion: "3.1.5",
      previousUsage: { inputTokens: 1_000, outputTokens: 200, cachedReadTokens: 300 },
    });
    bridge.applyResult({
      stopReason: "end_turn",
      usage: { inputTokens: 500, outputTokens: 100, cachedReadTokens: 200 },
    });
    const message: any = bridge.getOutput();
    expect(message.usage.input).toBeNull();
    expect(message.usage.output).toBeNull();
    expect(message.usage.cacheRead).toBeNull();
    expect(message.usage.transport.reason).toContain("moved below the session baseline");
    expect(message.usage.transport.reconciliation.terminal).toMatchObject({
      raw: { inputTokens: 500, outputTokens: 100, cachedReadTokens: 200 },
      baseline: { inputTokens: 1_000, outputTokens: 200, cachedReadTokens: 300 },
      attributed: false,
    });
    expect(message.usage.transport.reconciliation.ambiguous).toHaveLength(1);
    expect(message.usage.transport.reconciliation.ambiguous[0]).toMatchObject({
      source: "prompt-result",
      raw: { inputTokens: 500, outputTokens: 100, cachedReadTokens: 200 },
    });
    expect(bridge.getUsageReport().spend).toBeNull();
    expect(message.usage.cost.total).toBeNull();
    // The observed watermark stays at the highest confirmed cumulative value.
    expect(bridge.getCumulativeUsage()).toEqual({
      inputTokens: 1_000,
      outputTokens: 200,
      cachedReadTokens: 300,
    });
  });

  it("corroborates the concrete live 3.1.5 sparse terminal with matching same-episode _meta counters", () => {
    const bridge = createEventBridge({ push: () => {} } as any, MODEL, {
      usageFormat: "cumulative",
      agentVersion: "3.1.5",
    });
    // Retained live 3.1.5 Mistral Large 4 evidence: the same episode's
    // usage_update carried the cache breakdown the terminal omitted.
    bridge.handleUpdate({
      sessionUpdate: "usage_update",
      _meta: { promptTokens: 4_746, completionTokens: 21, cachedTokens: 0 },
    });
    bridge.applyResult({
      stopReason: "end_turn",
      usage: { inputTokens: 4_746, outputTokens: 21, totalTokens: 4_767 },
    });
    const message: any = bridge.getOutput();
    expect(message.usage.input).toBe(4_746);
    expect(message.usage.output).toBe(21);
    expect(message.usage.cacheRead).toBe(0);
    expect(message.usage.totalTokens).toBe(4_767);
    expect(message.usage.transport.reconciliation.terminal).toMatchObject({
      raw: { inputTokens: 4_746, outputTokens: 21, cachedReadTokens: null },
      corroborated: { inputTokens: 4_746, outputTokens: 21, cachedReadTokens: 0 },
      corroboratedFrom: "usage_update._meta",
      corroboratedKeys: ["cachedReadTokens"],
      attributed: true,
    });
    expect(bridge.getUsageReport().spend).toEqual({
      input: 4_746,
      output: 21,
      cacheRead: 0,
      cacheWrite: null,
      total: 4_767,
    });
    expect(message.usage.cost.total).toBeGreaterThan(0);
  });

  it("never merges a conflicting _meta snapshot into a sparse terminal", () => {
    const bridge = createEventBridge({ push: () => {} } as any, MODEL, {
      usageFormat: "cumulative",
      agentVersion: "3.1.5",
    });
    bridge.handleUpdate({
      sessionUpdate: "usage_update",
      _meta: { promptTokens: 4_746, completionTokens: 21, cachedTokens: 7 },
    });
    bridge.applyResult({
      stopReason: "end_turn",
      usage: { inputTokens: 4_747, outputTokens: 21 },
    });
    const message: any = bridge.getOutput();
    // The overlapping input differs, so no cache value is imported.
    expect(message.usage.cacheRead).toBeNull();
    expect(message.usage.input).toBeNull();
    expect(message.usage.output).toBe(21);
    expect(message.usage.transport.reconciliation.terminal).toMatchObject({
      raw: { inputTokens: 4_747, outputTokens: 21, cachedReadTokens: null },
      attributed: true,
    });
    expect(message.usage.transport.reconciliation.terminal.corroborated).toBeUndefined();
    expect(message.usage.transport.reconciliation.terminal.corroboratedFrom).toBeUndefined();
  });

  it("does not graft a missing input from a cache-only overlap", () => {
    const bridge = createEventBridge({ push: () => {} } as any, MODEL, {
      usageFormat: "cumulative",
      agentVersion: "3.1.5",
    });
    bridge.handleUpdate({
      sessionUpdate: "usage_update",
      _meta: { promptTokens: 4_746, completionTokens: 21, cachedTokens: 0 },
    });
    bridge.applyResult({
      stopReason: "end_turn",
      usage: { cachedReadTokens: 0 },
    });
    const message: any = bridge.getOutput();
    // Cache overlap alone does not identify the snapshot; input/output stay
    // unknown instead of being imported from the earlier observation.
    expect(message.usage.cacheRead).toBe(0);
    expect(message.usage.input).toBeNull();
    expect(message.usage.output).toBeNull();
    expect(message.usage.transport.reconciliation.terminal).toMatchObject({
      raw: { inputTokens: null, outputTokens: null, cachedReadTokens: 0 },
      attributed: true,
    });
    expect(message.usage.transport.reconciliation.terminal.corroborated).toBeUndefined();
  });
});
