import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assessAllowance, renderAllowance } from "pi-tether-core/allowance";
import { setActiveCatalogScope } from "../src/model-discovery.js";
import {
  allowanceAfterEach,
  allowanceBeforeEach,
  allowanceRead,
  factEntries,
  readLog,
  setup,
  writeControl,
  PROVIDER_ID,
} from "./vibe-allowance-harness.js";

beforeEach(allowanceBeforeEach);
afterEach(allowanceAfterEach);

const FUTURE = "2027-12-01T00:00:00Z";
const past = "2020-01-01T00:00:00Z";

describe("common Vibe allowance adapter contract", () => {
  it("offers public status, /tether-usage and provider_allowance from the same reader", async () => {
    const p = await setup({
      account: { status: "ready", plan: { kind: "chat", name: "Vibe EDU" }, budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const status = p.commands.find((c) => c.name === "vibe-status");
    const usage = p.commands.find((c) => c.name === "tether-usage");
    const tool = p.tools.find((t) => t.name === "provider_allowance");
    expect(status).toBeDefined();
    expect(usage).toBeDefined();
    expect(tool).toBeDefined();

    const statusNotes: string[] = [];
    await status.def.handler("", { hasUI: true, ui: { notify: (m: string) => statusNotes.push(m) } });
    expect(statusNotes.join("\n")).toContain("42%");

    const usageNotes: Array<{ message: string; type: string }> = [];
    await usage.def.handler(`${PROVIDER_ID} refresh`, { ui: { notify: (m: string, t: string) => usageNotes.push({ message: m, type: t }) } });
    expect(usageNotes).toHaveLength(1);
    expect(usageNotes[0].message).toContain("mistral-vibe");
    expect(usageNotes[0].message).toContain("42%");

    const toolResult = await tool.execute("call-1", { targets: [{ provider: PROVIDER_ID }], refresh: true });
    expect(toolResult.content[0]?.text).toContain("42%");
    expect(toolResult.details!.results[0]!.sources[0]!.observation.windows!.rows[0]!.usedPercent).toBe(42);
  }, 30_000);

  it("keeps valid, partial and malformed readings separate without throwing", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const valid = (await allowanceRead(p)).result;
    expect(valid.sources[0]?.windows[0]?.state).toBe("current");
    expect(valid.findings).toEqual([]);

    writeControl({ account: { status: "ready", budget: { usagePercentage: 42 } } });
    const partial = (await allowanceRead(p)).result;
    expect(partial.sources[0]!.observation.windows!.rows[0]!.usedPercent).toBe(42);
    expect(partial.sources[0]!.observation.windows!.rows[0]!.resetsAt).toBeNull();
    expect(partial.sources[0]!.observation.paygEnabled).toBeNull();
    expect(partial.sources[0]!.observation.uncertainty).toEqual(expect.arrayContaining(["missing_field"]));
    expect(renderAllowance(partial)).toContain("42%");

    writeControl({ account: { status: "ready", budget: { usagePercentage: "42", resetAt: "not-a-date", paygEnabled: "yes" } } });
    const malformed = (await allowanceRead(p)).result;
    expect(malformed.sources[0]!.observation.windows!.rows[0]!.usedPercent).toBeNull();
    expect(malformed.sources[0]!.observation.windows!.rows[0]!.resetsAt).toBeNull();
    expect(malformed.sources[0]!.observation.paygEnabled).toBeNull();
    expect(malformed.sources[0]!.observation.uncertainty).toEqual(
      expect.arrayContaining(["invalid_field"]),
    );
    expect(malformed.sources[0]!.windows[0]?.state).toBe("unknown");

    writeControl({ account: "not-an-object" });
    const malformedRoot = (await allowanceRead(p)).result;
    expect(malformedRoot.lastAttempt?.outcome).toBe("failed");
    expect(malformedRoot.lastAttempt?.reason).toBe("invalid_field");
  }, 30_000);

  it("keeps true zero, missing budget and missing PAYG distinct", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 0, resetAt: FUTURE, paygEnabled: true } },
    });
    const zero = (await allowanceRead(p)).result;
    expect(zero.sources[0]!.observation.windows!.rows[0]!.usedPercent).toBe(0);
    expect(zero.sources[0]!.windows[0]?.state).toBe("current");
    expect(renderAllowance(zero)).toContain("0%");

    const missingEnv = await setup({ account: { status: "ready" } });
    const missing = (await allowanceRead(missingEnv)).result;
    expect(missing.sources[0]!.observation.windows).toBeNull();
    expect(missing.sources[0]!.observation.paygEnabled).toBeNull();
    expect(missing.sources[0]!.observation.uncertainty).toEqual(
      expect.arrayContaining(["missing_field"]),
    );
    expect(assessAllowance(missing).map((f) => f.code)).toContain("unknown");
  }, 30_000);

  it("classifies expired, logged out, unavailable, failed refresh and cancellation", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: past, paygEnabled: true } },
    });
    const expired = (await allowanceRead(p)).result;
    expect(assessAllowance(expired).map((f) => f.code)).toContain("stale");

    writeControl({ accountDelayMs: 5_000, account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } } });
    const controller = new AbortController();
    const pending = allowanceRead(p, { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    const cancelled = (await pending).result;
    expect(cancelled.lastAttempt?.outcome).toBe("cancelled");

    writeControl({ accountError: { code: -32603, message: "canary prose private" } });
    const failed = (await allowanceRead(p)).result;
    expect(failed.lastAttempt?.reason).toBe("read_failed");
    expect(renderAllowance(failed)).not.toContain("canary prose private");

    writeControl({ account: { status: "unauthorized" } });
    const loggedOut = (await allowanceRead(p)).result;
    expect(loggedOut.lastAttempt?.reason).toBe("logged_out");
    const usage = p.commands.find((c) => c.name === "tether-usage");
    const notes: string[] = [];
    await usage.def.handler(PROVIDER_ID, { ui: { notify: (m: string) => notes.push(m) } });
    expect(notes.join("\n")).not.toContain("0%");

    writeControl({ account: { status: "unavailable" } });
    const unavailable = (await allowanceRead(p)).result;
    expect(unavailable.lastAttempt?.outcome).toBe("unavailable");
    expect(unavailable.lastAttempt?.reason).toBe("source_unavailable");
  }, 30_000);

  it("handles a switched endpoint and malformed binding evidence as superseded or unbound", async () => {
    const p = await setup({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
    });
    const first = (await allowanceRead(p)).result;
    expect(first.sources[0]!.windows[0]?.state).toBe("current");
    const firstScope = first.sources[0]!.observation.lane.scopeRef;

    setActiveCatalogScope({ endpoint: "https://example.invalid/v1", accountId: "acct-base", workspaceId: "ws-base", organizationId: "org-base" } as any);
    const changed = (await allowanceRead(p)).result;
    expect(changed.sources[0]!.observation.lane.scopeRef).not.toBe(firstScope);
    expect(changed.sources[0]!.windows[0]?.state).toBe("current");

    writeControl({
      account: { status: "ready", budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true } },
      identityError: { code: -32603, message: "lost sibling" },
    });
    const unbound = (await allowanceRead(p)).result;
    expect(unbound.sources[0]!.observation.windows!.rows[0]!.usedPercent).toBe(42);
    expect(unbound.sources[0]!.observation.uncertainty).toEqual(
      expect.arrayContaining(["unverified_binding", "missing_identity"]),
    );
    expect(assessAllowance(unbound).map((f) => f.code)).toContain("unbound");
  }, 30_000);

  it("records quota facts through the shared journal only with safe fields", async () => {
    const p = await setup({
      account: {
        status: "ready",
        plan: { kind: "chat", name: "Vibe EDU" },
        apiKey: { preview: "PREVIEW-COMMON-CANARY", scope: "vibe:read" },
        budget: { usagePercentage: 42, resetAt: FUTURE, paygEnabled: true },
      },
      identity: {
        id: "acct-base",
        email: "COMMON-EMAIL-CANARY@example.invalid",
        workspace: { id: "ws-base", name: "COMMON-WORKSPACE-CANARY" },
        organization: { id: "org-base", name: "COMMON-ORG-CANARY" },
      },
    });
    await allowanceRead(p);
    const journal = JSON.stringify(factEntries(p));
    for (const canary of ["PREVIEW-COMMON-CANARY", "COMMON-EMAIL-CANARY", "COMMON-WORKSPACE-CANARY", "COMMON-ORG-CANARY"]) {
      expect(journal).not.toContain(canary);
    }
    const quota = factEntries(p).filter((f) => f.event === "pi.provider.quota");
    expect(quota.length).toBeGreaterThan(0);
    expect(quota[quota.length - 1]!.data.schema).toBe("pi-provider-quota/v1");
    // Probe reads create no conversation or prompt in the fake process.
    expect(readLog().some((e) => e.method === "session/prompt")).toBe(false);
  }, 30_000);
});
