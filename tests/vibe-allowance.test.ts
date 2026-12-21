import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryAllowance, renderAllowance, assessAllowance } from "pi-tether-core/allowance";
import {
  allowanceAfterEach,
  allowanceBeforeEach,
  allowanceRead,
  DEFAULT_SCOPE,
  FAKE_SCRIPT,
  MODEL,
  cliStatusLine,
  factEntries,
  makeFakePi,
  readLog,
  runTurn,
  setup,
  writeControl,
  type FakePi,
} from "./vibe-allowance-harness.js";
import { providedFacts } from "./vibe-allowance-fixtures.js";
import { setActiveCatalogScope } from "../src/model-discovery.js";
import { CliProcess, parseAccountInfo } from "../src/cli-process.js";
import { cliStatus, formatLoginAccountSummary, recordStatus } from "../src/cli-status.js";
import { vibeScopeRef } from "../src/vibe-scope-ref.js";

beforeEach(allowanceBeforeEach);
afterEach(allowanceAfterEach);

describe("Vibe allowance reader", () => {
  it("maps the bound live session's budget without rescaling and keeps the exact session lane", async () => {
    const p = await setup({ account: { status: "ready", plan: { kind: "chat", name: "Vibe EDU" }, budget: { usagePercentage: 42, resetAt: "2027-12-01T00:00:00.000Z", paygEnabled: false } } });
    const turn = await runTurn(p);
    expect(turn.stopReason).toBe("stop");
    const promptPid = readLog().find((e) => e.method === "session/prompt")?.pid;
    const before = readLog().filter((e) => e.method === "_account/read").length;
    const { result } = await allowanceRead(p);
    const logs = readLog().filter((e) => e.method === "_account/read");
    expect(logs.length).toBe(before + 1);
    expect(logs[logs.length - 1].pid).toBe(promptPid);
    const source = result.sources[0];
    expect(source).toBeDefined();
    expect(source.observation.schema).toBe("pi-provider-quota/v1");
    expect(source.observation.method).toBe("rpc-read");
    expect(source.observation.paygEnabled).toBe(false);
    expect(source.observation.clock.basis).toBe("first-receipt");
    expect(source.observation.lane.bindingBasis).toBe("same-session");
    expect(source.observation.lane.scopeRef).toMatch(/^vibe-scope-[0-9a-f]+$/);
    expect(source.observation.windows?.rows[0].usedPercent).toBe(42);
    expect(source.observation.windows?.rows[0].resetsAt).toBe(Date.parse("2027-12-01T00:00:00.000Z"));
    expect(source.observation.windows?.rows[0].remainingPercent).toBeNull();
    expect(assessAllowance(result).map((f) => f.code)).toContain("credit-unavailable");
    const facts = factEntries(p).filter((f) => f.event === "pi.provider.quota");
    expect(facts.length).toBeGreaterThan(0);
    expect(facts[facts.length - 1].data.lane).toEqual(source.observation.lane);
  }, 30_000);

  it("never lets another live Pi session's process answer; no bound session uses the qualified probe", async () => {
    const p = await setup({}, "session-a");
    const other = await runTurn(p, "session-other");
    expect(other.stopReason).toBe("stop");
    const otherPid = readLog().find((e) => e.method === "session/prompt")?.pid;
    const accountPids = () => readLog().filter((e) => e.method === "_account/read").map((e) => e.pid);
    const before = accountPids().filter((pid) => pid === otherPid).length;
    const { result } = await allowanceRead(p);
    const after = accountPids().filter((pid) => pid === otherPid).length;
    expect(after).toBe(before);
    expect(result.sources[0].observation.lane.bindingBasis).toBe("same-config-home");
    const accountReads = readLog().filter((e) => e.method === "_account/read");
    expect(accountReads[accountReads.length - 1].pid).not.toBe(otherPid);
    expect(readLog().filter((e) => e.method === "session/prompt").length).toBe(1);
  }, 30_000);

  it("does not read through a live session verified on a different endpoint", async () => {
    const p = await setup({ account: { status: "ready", budget: { usagePercentage: 42, resetAt: "2027-12-01T00:00:00.000Z", paygEnabled: false } } });
    const turn = await runTurn(p);
    expect(turn.stopReason).toBe("stop");
    const promptPid = readLog().find((e) => e.method === "session/prompt")?.pid;
    const bound = (await allowanceRead(p)).result.sources[0].observation.lane;
    expect(bound.bindingBasis).toBe("same-session");

    setActiveCatalogScope({ ...DEFAULT_SCOPE, endpoint: "https://example.invalid/v1" } as any);
    const { result } = await allowanceRead(p);
    const reads = readLog().filter((e) => e.method === "_account/read");
    expect(reads[reads.length - 1].pid).not.toBe(promptPid);
    expect(result.sources[0].observation.lane.bindingBasis).toBe("same-config-home");
    expect(result.sources[0].observation.lane.scopeRef).not.toBe(bound.scopeRef);
  }, 30_000);

  it("keeps missing budget, missing PAYG and true zero distinct rather than inventing values", async () => {
    const p = await setup({ account: { status: "ready", plan: { kind: "chat", name: "Vibe EDU" } } });
    let first = (await allowanceRead(p)).result;
    expect(first.sources[0].observation.windows).toBeNull();
    expect(first.sources[0].observation.paygEnabled).toBeNull();
    expect(first.sources[0].observation.uncertainty).toContain("missing_field");

    writeControl({ account: { status: "ready", budget: { usagePercentage: 0, resetAt: "2027-12-01T00:00:00Z", paygEnabled: true } } });
    const zero = (await allowanceRead(p)).result;
    expect(zero.sources[0].observation.windows?.rows[0].usedPercent).toBe(0);
    expect(zero.sources[0].observation.paygEnabled).toBe(true);
    expect(assessAllowance(zero).map((f) => f.code)).not.toContain("credit-unavailable");

    writeControl({ account: { status: "ready", budget: { usagePercentage: 100, resetAt: "2027-12-01T00:00:00Z" } } });
    const full = (await allowanceRead(p)).result;
    expect(full.sources[0].observation.paygEnabled).toBeNull();
    expect(full.sources[0].observation.windows?.rows[0].usedPercent).toBe(100);
    expect(assessAllowance(full).map((f) => f.code)).toContain("meter-full");
  }, 30_000);

  it("keeps preview and identity canaries out of facts, status text and rendered output", async () => {
    const p = await setup({
      account: {
        status: "ready",
        plan: { kind: "chat", name: "Vibe Plan" },
        planOffer: { privateCanary: "PLANOFFER-CANARY" },
        rateLimitAction: { privateCanary: "RATELIMIT-CANARY" },
        apiKey: { preview: "PREVIEW-CANARY-xyz", scope: "vibe:read" },
        budget: { usagePercentage: 42, resetAt: "2027-12-01T00:00:00Z", paygEnabled: true },
      },
      identity: {
        id: "acct-canary-id-777",
        email: "IDENTITY-EMAIL-CANARY@example.invalid",
        first_name: "IDENTITY-FIRST-CANARY",
        last_name: "IDENTITY-LAST-CANARY",
        workspace: { id: "ws-canary-id-888", name: "IDENTITY-WORKSPACE-CANARY" },
        organization: { id: "org-canary-id-999", name: "IDENTITY-ORG-CANARY" },
      },
    });
    const { result } = await allowanceRead(p);
    // Identity changed from the catalog-attested base: the first observation must not be bound as current.
    const readAgain = (await allowanceRead(p)).result;
    const rendered = renderAllowance(readAgain);
    const statusText = cliStatusLine();
    const journal = JSON.stringify(p.appended);
    const facts = JSON.stringify(factEntries(p));
    for (const canary of [
      "PREVIEW-CANARY",
      "IDENTITY-EMAIL-CANARY",
      "IDENTITY-FIRST-CANARY",
      "IDENTITY-LAST-CANARY",
      "IDENTITY-WORKSPACE-CANARY",
      "IDENTITY-ORG-CANARY",
      "acct-canary-id-777",
      "ws-canary-id-888",
      "org-canary-id-999",
      "PLANOFFER-CANARY",
      "RATELIMIT-CANARY",
    ]) {
      expect(rendered).not.toContain(canary);
      expect(statusText).not.toContain(canary);
      expect(journal).not.toContain(canary);
      expect(facts).not.toContain(canary);
    }
    expect(rendered).toContain("provider mistral-vibe");
  }, 30_000);

  it("distinguishes logged out, expired, failed refresh and cancellation", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 50, resetAt: "2027-12-01T00:00:00Z", paygEnabled: true } },
    });
    const good = (await allowanceRead(p)).result;
    expect(good.sources.length).toBe(1);

    // Failed refresh keeps the last good observation and records the failed attempt.
    writeControl({ accountError: { code: -32603, message: "upstream canary prose" } });
    const failed = (await allowanceRead(p)).result;
    expect(failed.sources.length).toBe(1);
    expect(failed.sources[0].observation.windows?.rows[0].usedPercent).toBe(50);
    expect(failed.sources[0].observation.clock.observedAt).toBe(good.sources[0].observation.clock.observedAt);
    expect(failed.sources[0].observation.receivedAt).toBe(good.sources[0].observation.receivedAt);
    expect(failed.lastAttempt?.outcome).toBe("failed");
    expect(failed.lastAttempt?.reason).toBe("read_failed");
    expect(assessAllowance(failed).map((f) => f.code)).toContain("refresh-failed");
    expect(renderAllowance(failed)).not.toContain("upstream canary prose");

    // Logged out becomes a classified failure, not a zero budget.
    writeControl({ account: { status: "unauthorized" } });
    const loggedOut = (await allowanceRead(p)).result;
    expect(loggedOut.lastAttempt?.reason).toBe("logged_out");
    expect(renderAllowance(loggedOut)).not.toContain("usedPercent");

    // Expired reset interval is stale even with recent receipt.
    writeControl({ account: { status: "ready", budget: { usagePercentage: 5, resetAt: "2020-01-01T00:00:00Z", paygEnabled: true } } });
    const expired = (await allowanceRead(p)).result;
    expect(assessAllowance(expired).map((f) => f.code)).toContain("stale");

    // Cancellation settles as a cancelled attempt, without hanging or killing the parked process.
    writeControl({ accountDelayMs: 5_000, account: { status: "ready", budget: { usagePercentage: 7, resetAt: "2027-12-01T00:00:00Z", paygEnabled: true } } });
    const controller = new AbortController();
    const promise = allowanceRead(p, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const cancelled = (await promise).result;
    expect(cancelled.lastAttempt?.outcome).toBe("cancelled");
    expect(cancelled.lastAttempt?.reason).toBe("cancelled");
  }, 30_000);

  it("treats an account/principal switch as superseded rather than continuing the old lane", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 10, resetAt: "2027-12-01T00:00:00Z", paygEnabled: true } },
      identity: { id: "acct-base", workspace: { id: "ws-base" }, organization: { id: "org-base" } },
    });
    const first = (await allowanceRead(p)).result;
    const firstScope = first.sources[0].observation.lane.scopeRef;
    expect(first.sources[0].windows?.[0]?.state).toBe("current");
    writeControl({
      account: { status: "ready", budget: { usagePercentage: 20, resetAt: "2027-12-01T00:00:00Z", paygEnabled: true } },
      identity: { id: "acct-other", workspace: { id: "ws-base" }, organization: { id: "org-base" } },
    });
    const switched = (await allowanceRead(p)).result;
    // Previous lane evidence is not retained as current under the new principal.
    expect(switched.lastAttempt?.reason).toBe("superseded");
    expect(switched.sources).toEqual([]);
    const next = (await allowanceRead(p)).result;
    expect(next.sources).toHaveLength(1);
    expect(next.sources[0].windows?.[0]?.state).toBe("current");
    expect(next.sources[0].observation.windows?.rows[0].usedPercent).toBe(20);
    // Different principals never share a scope reference.
    expect(next.sources[0].observation.lane.scopeRef).not.toBe(firstScope);
  }, 30_000);

  it("records _session/retrying as a category-only notice, not a quota or execution", async () => {
    const p = await setup({
      retry: { category: "rate_limited", detail: "RETRY-DETAIL-CANARY prose" },
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: "2027-12-01T00:00:00Z", paygEnabled: true } },
    });
    const turn = await runTurn(p);
    expect(turn.stopReason).toBe("stop");
    const earlyFacts = factEntries(p);
    const retryFacts = earlyFacts.filter((f) => f.event === "pi.provider.retry");
    expect(retryFacts).toHaveLength(1);
    const fact = retryFacts[0].data;
    expect(fact.schema).toBe("pi-provider-retry/v1");
    expect(fact.layer).toBe("vendor-turn");
    expect(fact.phase).toBe("notice");
    expect(fact.category).toBe("throttle");
    expect(fact.evidenceClass).toBe("typed");
    expect(fact.confidence).toBe("confirmed");
    expect(fact.failedAttempt).toBeNull();
    expect(fact.nextAttempt).toBeNull();
    expect(fact.outcome).toBeNull();
    expect(JSON.stringify(earlyFacts)).not.toContain("RETRY-DETAIL-CANARY");
    expect(earlyFacts.some((f) => f.event === "pi.provider.quota")).toBe(false);

    writeControl({ retry: { category: "some_future_category", detail: "another canary" } });
    await runTurn(p, p.sessionId);
    const retries = factEntries(p).filter((f) => f.event === "pi.provider.retry");
    const second = retries[retries.length - 1].data;
    expect(second.category).toBe("unknown");
    expect(second.confidence).toBe("uncertain");
    expect(second.uncertainty).toContain("unknown_code");
  }, 30_000);

  it("keeps observed usage when the sibling identity read fails, marking identity uncertainty", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: "2027-12-01T00:00:00Z", paygEnabled: true } },
      identityError: { code: -32603, message: "identity sibling failed" },
    });
    const { result } = await allowanceRead(p);
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0].observation.windows?.rows[0].usedPercent).toBe(42);
    expect(result.sources[0].observation.uncertainty).toEqual(
      expect.arrayContaining(["missing_identity", "unverified_binding"]),
    );
    expect(assessAllowance(result).map((f) => f.code)).toContain("unbound");
  }, 30_000);

  it("keeps shared -31001 rate limits distinct from typed usage_limit quota", async () => {
    const p = await setup({
      promptError: { code: -31001, message: "exhausted allowance", data: { reason: "usage_limit" } },
    });
    const quota = await runTurn(p);
    expect(quota.stopReason).toBe("error");
    expect(quota.errorMessage).toMatch(/allowance|quota/i);

    const p2 = await setup({
      promptError: { code: -31001, message: "too many requests", data: {} },
    });
    const rate = await runTurn(p2);
    expect(rate.stopReason).toBe("error");
    expect(rate.errorMessage).toMatch(/rate/i);
    expect(rate.errorMessage).not.toMatch(/allowance|quota/i);
    expect(factEntries(p2).some((f) => f.event === "pi.provider.retry")).toBe(false);
  }, 30_000);

  it("serves /vibe-status through the same reader and renderer while preserving existing status content", async () => {
    const p = await setup({
      account: {
        status: "ready",
        plan: { kind: "chat", name: "Vibe EDU" },
        budget: { usagePercentage: 42, resetAt: "2027-12-01T00:00:00Z", paygEnabled: false },
      },
    });
    const cmd = p.commands.find((c) => c.name === "vibe-status");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    await cmd.def.handler("", { hasUI: true, ui: { notify: (message: string, type: string) => notes.push({ message, type }) } });
    const joined = notes.map((n) => n.message).join("\n");
    expect(joined).toContain("provider mistral-vibe");
    expect(joined).toContain("vibe-budget");
    expect(joined).toContain("42%");
    expect(joined).toContain("binary:");

    writeControl({ account: { status: "unauthorized" } });
    notes.length = 0;
    await cmd.def.handler("", { hasUI: true, ui: { notify: (message: string, type: string) => notes.push({ message, type }) } });
    expect(notes.some((n) => /not signed in/i.test(n.message))).toBe(true);
  }, 30_000);
});

describe("PR #46 review blockers: allowance isolation, continuity and retry ownership", () => {
  const FUTURE = "2027-12-01T00:00:00Z";
  const OTHER_IDENTITY = { id: "acct-other", workspace: { id: "ws-base" }, organization: { id: "org-base" } };

  // Pause the fake ACP inside one RPC method while `between` runs, so a
  // branch move or session replacement lands mid-flight.
  async function gated(
    p: any,
    method: string,
    action: () => Promise<any>,
    between: () => Promise<any>,
  ): Promise<any> {
    const addr = join(process.env.TMPDIR!, "gate.sock");
    const server = net.createServer();
    server.listen(addr);
    await once(server, "listening");
    const connected = once(server, "connection");
    const marker = `if (method === "${method}") {`;
    expect(FAKE_SCRIPT.includes(marker)).toBe(true);
    writeFileSync(
      p.fake.bin,
      FAKE_SCRIPT.replace(
        marker,
        marker + `await new Promise(ok=>require('node:net').createConnection(${JSON.stringify(addr)}).on('end',ok));`,
      ),
    );
    const work = action();
    const [client] = await connected;
    try {
      await between();
    } finally {
      (client as net.Socket).end();
      server.close();
    }
    return await work;
  }

  it("never prints session A's legacy budget in session B after a failed refresh", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const cmd = p.commands.find((c) => c.name === "vibe-status");
    const notesA: string[] = [];
    await cmd.def.handler("", { hasUI: true, ui: { notify: (m: string) => notesA.push(m) } });
    expect(notesA.join("\n")).toContain("42%");

    const managerB = {
      getSessionId: () => "session-b",
      getLeafId: () => null,
      getSessionFile: () => null,
      getBranch: () => [],
      getEntries: () => [],
    };
    const ctxB: any = {
      sessionManager: managerB,
      hasUI: true,
      modelRegistry: undefined,
      ui: { notify() {}, setWidget() {}, onTerminalInput: () => () => {} },
    };
    await p.emit("session_start", { type: "session_start" }, ctxB);
    writeControl({ accountError: { code: -32603, message: "read failed" } });
    const notesB: string[] = [];
    await cmd.def.handler("", { hasUI: true, ui: { notify: (m: string) => notesB.push(m) } });
    const joinedB = notesB.join("\n");
    expect(joinedB).not.toContain("42%");
    expect(joinedB).not.toContain("vibe budget usage");
  }, 30_000);

  it("strips private identity fields at legacy ingress and in both legacy formatters", () => {
    const canaries = [
      "CANARY-EMAIL@example.invalid",
      "CANARY-FIRST",
      "CANARY-LAST",
      "CANARY-NAME",
      "CANARY-WORKSPACE",
      "CANARY-ORG",
      "acct-canary-id",
      "ws-canary-id",
      "org-canary-id",
    ];
    const info = parseAccountInfo(
      {
        status: "ready",
        plan: { kind: "chat", name: "Pro" },
        budget: { usagePercentage: 12, resetAt: FUTURE, paygEnabled: true },
        email: "CANARY-EMAIL@example.invalid",
        accountName: "CANARY-NAME",
      },
      {
        id: "acct-canary-id",
        email: "CANARY-EMAIL@example.invalid",
        first_name: "CANARY-FIRST",
        last_name: "CANARY-LAST",
        name: "CANARY-NAME",
        workspace: { id: "ws-canary-id", name: "CANARY-WORKSPACE" },
        organization: { id: "org-canary-id", name: "CANARY-ORG" },
      },
    );
    for (const canary of canaries) {
      expect(JSON.stringify(info)).not.toContain(canary);
      expect(formatLoginAccountSummary(info)).not.toContain(canary);
    }
    recordStatus({
      account: {
        email: "CANARY-EMAIL@example.invalid",
        accountName: "CANARY-NAME",
        workspace: "CANARY-WORKSPACE",
        organization: "CANARY-ORG",
        planName: "Pro",
      } as any,
    });
    const line = cliStatusLine();
    for (const canary of canaries) expect(line).not.toContain(canary);
    const summary = formatLoginAccountSummary({
      email: "CANARY-EMAIL@example.invalid",
      accountName: "CANARY-NAME",
      workspace: "CANARY-WORKSPACE",
      organization: "CANARY-ORG",
      planName: "Pro",
    } as any);
    for (const canary of canaries) expect(summary).not.toContain(canary);
  });

  it("mints random generation-local scope references", () => {
    expect(vibeScopeRef()).not.toBe(vibeScopeRef());
  });

  it("retires cached evidence when the catalog principal changes on the same endpoint", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const first = (await allowanceRead(p)).result;
    expect(first.sources[0]!.windows[0]?.state).toBe("current");
    setActiveCatalogScope({ ...DEFAULT_SCOPE, accountId: "acct-other" } as any);
    const cached = (await allowanceRead(p, { refresh: false })).result;
    expect(cached.sources.flatMap((s) => s.windows.map((w) => w.state))).not.toContain("current");
  }, 30_000);

  it("retires cached evidence on logout while keeping the logged_out attempt", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const first = (await allowanceRead(p)).result;
    expect(first.sources[0]!.windows[0]?.state).toBe("current");
    writeControl({ account: { status: "unauthorized" } });
    const loggedOut = (await allowanceRead(p)).result;
    expect(loggedOut.lastAttempt?.reason).toBe("logged_out");
    expect(loggedOut.sources.flatMap((s) => s.windows.map((w) => w.state))).not.toContain("current");
    const cached = (await allowanceRead(p, { refresh: false })).result;
    expect(cached.sources.flatMap((s) => s.windows.map((w) => w.state))).not.toContain("current");
  }, 30_000);

  it("records a principal switch's new observation once, unbound, without returning it as the old budget", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
      identity: { id: "acct-base", workspace: { id: "ws-base" }, organization: { id: "org-base" } },
    });
    const first = (await allowanceRead(p)).result;
    const firstScope = first.sources[0]!.observation.lane.scopeRef;
    const before = factEntries(p).filter((f) => f.event === "pi.provider.quota").length;
    writeControl({
      account: { status: "ready", budget: { usagePercentage: 77, resetAt: FUTURE, paygEnabled: true } },
      identity: { id: "acct-other", workspace: { id: "ws-base" }, organization: { id: "org-base" } },
    });
    const switched = (await allowanceRead(p)).result;
    expect(switched.lastAttempt?.reason).toBe("superseded");
    expect(switched.sources).toEqual([]);
    const quotaFacts = factEntries(p).filter((f) => f.event === "pi.provider.quota");
    const added = quotaFacts.slice(before);
    expect(added).toHaveLength(1);
    expect(added[0].data.windows.rows[0].usedPercent).toBe(77);
    expect(added[0].data.lane.scopeRef).not.toBe(firstScope);
    expect(added[0].data.lane.binding).toBe("unverified");
    expect(added[0].data.uncertainty).toContain("unverified_binding");
    const next = (await allowanceRead(p)).result;
    expect(next.sources[0]!.windows[0]?.state).toBe("current");
    expect(next.sources[0]!.observation.windows?.rows[0].usedPercent).toBe(77);
    expect(next.sources[0]!.observation.lane.scopeRef).not.toBe(firstScope);
  }, 30_000);

  it("never records a switch-discovered reading onto a branch moved during the read", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
      identity: { id: "acct-base", workspace: { id: "ws-base" }, organization: { id: "org-base" } },
    });
    p.pi.appendEntry("initial", {});
    await allowanceRead(p);
    const quotas = () => factEntries(p).filter((f) => f.event === "pi.provider.quota");
    const before = quotas().length;
    writeControl({
      account: { status: "ready", budget: { usagePercentage: 77, resetAt: FUTURE, paygEnabled: true } },
      identity: OTHER_IDENTITY,
    });
    const { result } = await gated(p, "_account/read", () => allowanceRead(p), async () => {
      p.branch.length = 0;
      p.pi.appendEntry("new-branch", {});
    });
    expect(result.lastAttempt?.reason).toBe("superseded");
    expect(result.sources).toEqual([]);
    // Recorded with the initiating read's pinned capture: stale after the
    // move, so refused, exactly as a normal pull's own observation would be.
    expect(quotas().length).toBe(before);
    expect(JSON.stringify(p.branch)).not.toContain("pi.provider.quota");
  });

  it("retires the lane on logout without recording a reading Vibe never sent", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const first = (await allowanceRead(p)).result;
    expect(first.sources[0]!.windows[0]?.state).toBe("current");
    const quotas = () => factEntries(p).filter((f) => f.event === "pi.provider.quota");
    const before = quotas().length;
    writeControl({ account: { status: "unauthorized" } });
    const out = (await allowanceRead(p)).result;
    expect(out.lastAttempt?.reason).toBe("logged_out");
    const current = (r: any) => r.sources.flatMap((s: any) => s.windows).filter((w: any) => w.state === "current");
    expect(current(out)).toEqual([]);
    expect(current((await allowanceRead(p, { refresh: false })).result)).toEqual([]);
    // Core retires the rows itself; nothing synthetic is journalled.
    expect(quotas().length).toBe(before);
  });

  it("starts a new bound generation after a live session reports logout and recovers", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    expect((await runTurn(p)).stopReason).toBe("stop");
    const first = (await allowanceRead(p)).result;
    expect(first.sources[0]!.observation.lane.bindingBasis).toBe("same-session");
    writeControl({ account: { status: "unauthorized" } });
    expect((await allowanceRead(p)).result.lastAttempt?.reason).toBe("logged_out");
    writeControl({ account: { status: "ready", budget: { usagePercentage: 43, resetAt: FUTURE, paygEnabled: true } } });
    const back = (await allowanceRead(p)).result;
    expect(back.sources[0]!.observation.lane.bindingBasis).toBe("same-session");
    expect(back.sources[0]!.observation.lane.scopeRef).not.toBe(first.sources[0]!.observation.lane.scopeRef);
  });

  it("rejects retry facts from a non-initiating session", async () => {
    const p = await setup({
      retry: { category: "rate_limited", detail: "RETRY-DETAIL-CANARY" },
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const turn = await runTurn(p, "session-other");
    expect(turn.stopReason).toBe("stop");
    expect(factEntries(p).filter((f) => f.event === "pi.provider.retry")).toHaveLength(0);
  }, 30_000);

  it("keeps retry detail out of debug dumps while recording the category-only fact", async () => {
    const dumpDir = mkdtempSync(join(tmpdir(), "vibe-dump-"));
    process.env.PI_MISTRAL_VIBE_TETHER_DUMP = dumpDir;
    try {
      const p = await setup({
        retry: { category: "rate_limited", detail: "RETRY-DETAIL-CANARY" },
        account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
      });
      const turn = await runTurn(p);
      expect(turn.stopReason).toBe("stop");
      expect(factEntries(p).filter((f) => f.event === "pi.provider.retry")).toHaveLength(1);
      const frames = existsSync(join(dumpDir, "frames.jsonl"))
        ? readFileSync(join(dumpDir, "frames.jsonl"), "utf8")
        : "";
      expect(frames).not.toContain("RETRY-DETAIL-CANARY");
      expect(frames).not.toContain("_session/retrying");
    } finally {
      delete process.env.PI_MISTRAL_VIBE_TETHER_DUMP;
    }
  }, 30_000);

  it("does not let a probe principal from another endpoint skip the endpoint mismatch check", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const first = (await allowanceRead(p)).result;
    expect(first.sources[0]!.windows[0]?.state).toBe("current");
    writeControl({
      account: { status: "ready", budget: { usagePercentage: 77, resetAt: FUTURE, paygEnabled: true } },
      identity: OTHER_IDENTITY,
    });
    const switched = (await allowanceRead(p)).result;
    expect(switched.lastAttempt?.reason).toBe("superseded");
    setActiveCatalogScope({ ...DEFAULT_SCOPE, endpoint: "https://example.invalid/v1" } as any);
    const afterEndpointChange = (await allowanceRead(p)).result;
    expect(afterEndpointChange.lastAttempt?.reason).toBe("superseded");
    expect(afterEndpointChange.sources).toEqual([]);
  }, 30_000);

  it("does not let a stale probe principal override a newer catalog principal", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    await allowanceRead(p);
    writeControl({
      account: { status: "ready", budget: { usagePercentage: 77, resetAt: FUTURE, paygEnabled: true } },
      identity: OTHER_IDENTITY,
    });
    const switched = (await allowanceRead(p)).result;
    expect(switched.lastAttempt?.reason).toBe("superseded");
    setActiveCatalogScope({ ...DEFAULT_SCOPE, accountId: "third" } as any);
    const afterCatalogChange = (await allowanceRead(p)).result;
    expect(afterCatalogChange.lastAttempt?.reason).toBe("superseded");
    expect(afterCatalogChange.sources).toEqual([]);
  }, 30_000);

  it("keys the probe generation on the effective source Vibe home", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const first = (await allowanceRead(p)).result;
    expect(first.sources[0]!.windows[0]?.state).toBe("current");
    process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME = mkdtempSync(join(tmpdir(), "t-other-home-"));
    const cached = (await allowanceRead(p, { refresh: false })).result;
    expect(cached.sources.flatMap((s) => s.windows.map((w) => w.state))).not.toContain("current");
  }, 30_000);

  it("starts a new generation after logout, never superseded on the first read back", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const first = (await allowanceRead(p)).result;
    const firstScope = first.sources[0]!.observation.lane.scopeRef;
    writeControl({ account: { status: "unauthorized" } });
    const loggedOut = (await allowanceRead(p)).result;
    expect(loggedOut.lastAttempt?.reason).toBe("logged_out");
    // Re-login as the same principal: a new generation, not the old lane.
    writeControl({});
    const back = (await allowanceRead(p)).result;
    expect(back.lastAttempt?.reason).not.toBe("superseded");
    expect(back.sources[0]!.windows[0]?.state).toBe("current");
    expect(back.sources[0]!.observation.windows?.rows[0]?.usedPercent).toBe(42);
    expect(back.sources[0]!.observation.lane.scopeRef).not.toBe(firstScope);
    // Logout again, then sign in as a different account (the catalog
    // refresh after sign-in names the new principal): the first read of
    // the new principal is current in its own generation, not superseded
    // by the logged-out principal's continuity.
    writeControl({ account: { status: "unauthorized" } });
    await allowanceRead(p);
    setActiveCatalogScope({ ...DEFAULT_SCOPE, accountId: "acct-other" } as any);
    writeControl({
      account: { status: "ready", budget: { usagePercentage: 77, resetAt: FUTURE, paygEnabled: true } },
      identity: OTHER_IDENTITY,
    });
    const other = (await allowanceRead(p)).result;
    expect(other.lastAttempt?.reason).not.toBe("superseded");
    expect(other.sources[0]!.windows[0]?.state).toBe("current");
    expect(other.sources[0]!.observation.windows?.rows[0]?.usedPercent).toBe(77);
    expect(other.sources[0]!.observation.lane.scopeRef).not.toBe(firstScope);
    expect(other.sources[0]!.observation.lane.scopeRef).not.toBe(back.sources[0]!.observation.lane.scopeRef);
  }, 30_000);

  it("clears the legacy account status on session_start", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    recordStatus({ account: { planName: "Pro", usagePercentage: 42 } });
    expect(cliStatus().account).toBeDefined();
    const managerB = {
      getSessionId: () => "session-b",
      getLeafId: () => null,
      getSessionFile: () => null,
      getBranch: () => [],
      getEntries: () => [],
    };
    const ctxB: any = {
      sessionManager: managerB,
      hasUI: true,
      modelRegistry: undefined,
      ui: { notify() {}, setWidget() {}, onTerminalInput: () => () => {} },
    };
    await p.emit("session_start", { type: "session_start" }, ctxB);
    expect(cliStatus().account).toBeUndefined();
  }, 30_000);

  it("does not append a retry fact onto a branch moved during the prompt", async () => {
    const p = await setup({
      retry: { category: "connection" },
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    p.pi.appendEntry("initial", {});
    const turn = await gated(p, "session/prompt", () => runTurn(p), async () => {
      p.branch.length = 0;
      p.pi.appendEntry("new-branch", {});
    });
    expect(turn.stopReason).toBe("stop");
    expect(factEntries(p).filter((f) => f.event === "pi.provider.retry")).toHaveLength(0);
  }, 30_000);

  it("does not append a retry fact to a same-ID session replaced during setup", async () => {
    const p = await setup({
      retry: { category: "connection" },
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const replacement = makeFakePi(p.sessionId);
    const turn = await gated(p, "session/new", () => runTurn(p), async () => {
      await p.emit("session_start", { type: "session_start" }, replacement.ctx);
    });
    expect(turn.stopReason).toBe("stop");
    expect(factEntries(p).filter((f) => f.event === "pi.provider.retry")).toHaveLength(0);
    expect(factEntries(replacement as any).filter((f) => f.event === "pi.provider.retry")).toHaveLength(0);
  }, 30_000);

  it("records a parked process's second-turn retry under the second turn's pin", async () => {
    const p = await setup({
      retry: { category: "connection" },
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    p.pi.appendEntry("initial", {});
    const first = await runTurn(p);
    expect(first.stopReason).toBe("stop");
    expect(factEntries(p).filter((f) => f.event === "pi.provider.retry")).toHaveLength(1);
    // The branch moves between turns: turn 1's initiation pin is stale, so
    // only turn 2's own per-prompt pin can record its retry fact. Turn 2
    // continues the parked process (its history prefix matches turn 1's
    // acknowledged checkpoint, with one new user message as the delta).
    p.branch.length = 0;
    p.pi.appendEntry("new-branch", {});
    const secondStream: any = p.providers[0].config.streamSimple(
      MODEL,
      {
        systemPrompt: "sys",
        messages: [
          { role: "user", content: "hi", timestamp: Date.now() },
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
          { role: "user", content: "again", timestamp: Date.now() },
        ],
        tools: [],
      },
      { sessionId: p.sessionId },
    );
    const second = await secondStream.result();
    expect(second.stopReason).toBe("stop");
    expect(factEntries(p).filter((f) => f.event === "pi.provider.retry")).toHaveLength(2);
  }, 30_000);

  it("marks a retry lane unverified when no scope is attested", async () => {
    const p = await setup({
      retry: { category: "connection" },
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const facts: Array<{ event: string; data: any }> = [];
    const recordFact = (event: string, data: unknown) => {
      facts.push({ event, data });
      return { journal: "recorded", trace: "off" } as any;
    };
    const cli = await CliProcess.open({
      sessionId: p.sessionId,
      modelId: "mistral-large-4-0",
      systemPrompt: "test",
      tools: [],
      requestSignature: "test",
      handoffSocket: "",
      recordFact,
    });
    let resolvePrompt!: () => void;
    const prompted = new Promise<void>((resolve) => { resolvePrompt = resolve; });
    cli.attach({
      onUpdate() {},
      onHandoffCall() {},
      async onClose() {},
      async onFatal() {},
      async onPromptResult() { resolvePrompt(); },
    });
    cli.sendPrompt([{ type: "text", text: "hi" } as any], recordFact);
    await prompted;
    const retries = facts.filter((f) => f.event === "pi.provider.retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]!.data.lane.binding).toBe("unverified");
    expect(retries[0]!.data.lane.bindingBasis).toBe("none");
    await cli.retire(["test"]);
  }, 30_000);
});
