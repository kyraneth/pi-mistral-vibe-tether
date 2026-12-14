/**
 * Fail-first tests for two catalog preservation invariants:
 * 1. Transient scope/identity probe failures (unverified_scope, unavailable, error)
 *    must preserve the saved models-store.json entry and last-good rows while still
 *    retiring parked children and keeping verify-before-run refusal intact.
 * 2. Background anti-shrink within the same attested scope must compare per-model
 *    effort metadata (effortLevels and effortLevelsKnown), not just model IDs.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
  createVibeProvider,
  serializeVibeScope,
  setActiveCatalogScope,
  type VibeCatalogQueryResult,
  type VibeCatalogScope,
} from "../src/model-discovery.js";
import {
  setVibeCatalog,
  vibeCatalog,
  vibeModels,
  type VibeModelSpec,
} from "../src/catalog.js";
import { PROVIDER_ID } from "../src/event-bridge.js";
import { resetStatusForTests } from "../src/cli-status.js";
import { retireAllCliProcesses } from "../src/cli-process.js";
import { cleanupRuntimeDir, resetRuntimeDirForTests } from "../src/runtime-dir.js";

const SCOPE_A: VibeCatalogScope = {
  endpoint: "https://api.mistral.ai/v1",
  accountId: "acct-alpha",
  workspaceId: "ws-alpha",
  organizationId: "org-alpha",
};

const SCOPE_B: VibeCatalogScope = {
  endpoint: "https://api.mistral.ai/v1",
  accountId: "acct-beta",
  workspaceId: "ws-beta",
  organizationId: "org-beta",
};

const temps: string[] = [];

function freshDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function makeSpec(
  id: string,
  effortLevels: readonly ("off" | "low" | "medium" | "high" | "xhigh" | "max")[],
  effortLevelsKnown = true,
): VibeModelSpec {
  return {
    id,
    name: id,
    rawContextWindow: 400_000,
    vibeAutoCompactThreshold: 400_000,
    contextWindow: 384_000,
    maxTokens: 262_144,
    supportsImages: true,
    effortLevels: [...effortLevels],
    effortLevelsKnown,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costKnown: false,
  };
}

function seedDiskAndStore(
  agentDir: string,
  store: InMemoryModelsStore,
  scope: VibeCatalogScope,
  specs: readonly VibeModelSpec[],
) {
  const models = vibeModels({ images: true }, specs);
  const etag = serializeVibeScope(scope);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "models-store.json"),
    JSON.stringify({ [PROVIDER_ID]: { models, checkedAt: Date.now(), etag } }),
    "utf8",
  );
  return store.write(PROVIDER_ID, { models: models as any, checkedAt: Date.now(), etag });
}

afterEach(async () => {
  await retireAllCliProcesses("test_cleanup");
  cleanupRuntimeDir();
  resetRuntimeDirForTests();
  resetStatusForTests();
  setActiveCatalogScope(undefined);
  setVibeCatalog([]);
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("Defect 1: transient scope/identity failures preserve saved models-store.json", () => {
  const transientAnswers: Array<{ name: string; answer: VibeCatalogQueryResult }> = [
    {
      name: "unverified_scope",
      answer: { status: "unverified_scope", reason: "Mistral Vibe could not verify the signed-in account, workspace, and endpoint scope." },
    },
    {
      name: "unavailable",
      answer: { status: "unavailable", reason: "ENOENT: vibe-app-server not found" },
    },
    {
      name: "error",
      answer: { status: "error", reason: "vibe-app-server exited (1) before answering" },
    },
  ];

  for (const { name, answer } of transientAnswers) {
    it(`background refresh preserves saved models-store.json and picker rows on ${name}`, async () => {
      const agentDir = freshDir("t-pres-bg-");
      const store = new InMemoryModelsStore();
      const specs = [
        makeSpec("mistral-large-4-0", ["low", "medium", "high"]),
        makeSpec("deepseek-v4-1-flash-1017", ["off", "low", "high", "max"]),
      ];
      await seedDiskAndStore(agentDir, store, SCOPE_A, specs);

      const notices: string[] = [];
      const models = createModels({ modelsStore: store });
      const provider = createVibeProvider({
        agentDir,
        queryCatalog: async () => answer,
        onNotice: (m) => notices.push(m),
      });
      models.setProvider(provider);

      const result = await models.refresh({ allowNetwork: true });
      expect(result.errors.get(PROVIDER_ID)).toBeUndefined();
      expect(provider.getModels().map((m: any) => m.id).sort()).toEqual([
        "deepseek-v4-1-flash-1017",
        "mistral-large-4-0",
      ]);
      expect(vibeCatalog().map((s) => s.id).sort()).toEqual([
        "deepseek-v4-1-flash-1017",
        "mistral-large-4-0",
      ]);
      const stored = await store.read(PROVIDER_ID);
      expect(stored).toBeDefined();
      expect(stored?.etag).toBe(serializeVibeScope(SCOPE_A));
      expect((stored?.models ?? []).map((m: any) => m.id).sort()).toEqual([
        "deepseek-v4-1-flash-1017",
        "mistral-large-4-0",
      ]);
      // Does not suggest /vibe-login on a transient outage.
      expect(notices.some((n) => /\/vibe-login/i.test(n))).toBe(false);

      // Next offline start still restores the preserved snapshot.
      const models2 = createModels({ modelsStore: store });
      const provider2 = createVibeProvider({
        agentDir,
        queryCatalog: async () => answer,
      });
      models2.setProvider(provider2);
      await models2.refresh({ allowNetwork: false });
      expect(provider2.getModels().map((m: any) => m.id).sort()).toEqual([
        "deepseek-v4-1-flash-1017",
        "mistral-large-4-0",
      ]);
    });

    it(`forced refresh rejects while still preserving saved models-store.json on ${name}`, async () => {
      const agentDir = freshDir("t-pres-force-");
      const store = new InMemoryModelsStore();
      const specs = [
        makeSpec("mistral-large-4-0", ["low", "medium", "high"]),
        makeSpec("deepseek-v4-1-flash-1017", ["off", "low", "high", "max"]),
      ];
      await seedDiskAndStore(agentDir, store, SCOPE_A, specs);

      const models = createModels({ modelsStore: store });
      const provider = createVibeProvider({
        agentDir,
        queryCatalog: async () => answer,
      });
      models.setProvider(provider);

      const result = await models.refresh({ allowNetwork: true, force: true });
      expect(result.errors.get(PROVIDER_ID)).toBeDefined();
      expect(provider.getModels().map((m: any) => m.id).sort()).toEqual([
        "deepseek-v4-1-flash-1017",
        "mistral-large-4-0",
      ]);
      expect(vibeCatalog().map((s) => s.id).sort()).toEqual([
        "deepseek-v4-1-flash-1017",
        "mistral-large-4-0",
      ]);
      const stored = await store.read(PROVIDER_ID);
      expect(stored).toBeDefined();
      expect(stored?.etag).toBe(serializeVibeScope(SCOPE_A));
      expect((stored?.models ?? []).map((m: any) => m.id).sort()).toEqual([
        "deepseek-v4-1-flash-1017",
        "mistral-large-4-0",
      ]);
    });
  }

  it("positive control: confirmed signed_out still clears models-store.json and picker rows", async () => {
    const agentDir = freshDir("t-pres-signedout-");
    const store = new InMemoryModelsStore();
    await seedDiskAndStore(agentDir, store, SCOPE_A, [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"]),
    ]);

    const models = createModels({ modelsStore: store });
    const provider = createVibeProvider({
      agentDir,
      queryCatalog: async () => ({ status: "signed_out" }),
    });
    models.setProvider(provider);

    const result = await models.refresh({ allowNetwork: true });
    expect(result.errors.get(PROVIDER_ID)?.message ?? "").toMatch(/\/vibe-login/);
    expect(provider.getModels()).toEqual([]);
    expect(vibeCatalog()).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
  });

  it("positive control: confirmed scope switch with catalog_failed still clears prior account models", async () => {
    const agentDir = freshDir("t-pres-switchfail-");
    const store = new InMemoryModelsStore();
    await seedDiskAndStore(agentDir, store, SCOPE_A, [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"]),
    ]);

    const models = createModels({ modelsStore: store });
    const provider = createVibeProvider({
      agentDir,
      queryCatalog: async () => ({
        status: "catalog_failed",
        scope: SCOPE_B,
        models: [],
        reason: "Account catalog not fetched",
      }),
    });
    models.setProvider(provider);

    const result = await models.refresh({ allowNetwork: true });
    expect(result.errors.get(PROVIDER_ID)).toBeDefined();
    expect(provider.getModels()).toEqual([]);
    expect(vibeCatalog()).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
  });
});

describe("Defect 2: background anti-shrink compares effort metadata as well as model IDs", () => {
  it("blocks same-scope background refresh when a same-ID model loses an effort level", async () => {
    const agentDir = freshDir("t-effort-drop-");
    const store = new InMemoryModelsStore();
    const initial = [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"]),
      makeSpec("deepseek-v4-1-flash-1017", ["off", "low", "high", "max"]),
    ];
    await seedDiskAndStore(agentDir, store, SCOPE_A, initial);

    // Same IDs, but mistral-large-4-0 lost "high"!
    const degraded = [
      makeSpec("mistral-large-4-0", ["low", "medium"]),
      makeSpec("deepseek-v4-1-flash-1017", ["off", "low", "high", "max"]),
    ];
    const models = createModels({ modelsStore: store });
    const provider = createVibeProvider({
      agentDir,
      queryCatalog: async () => ({ status: "ok", complete: true, scope: SCOPE_A, models: degraded }),
    });
    models.setProvider(provider);

    await models.refresh({ allowNetwork: true });

    const liveLarge = provider.getModels().find((m: any) => m.id === "mistral-large-4-0");
    expect(liveLarge?.thinkingLevelMap?.high).toBe("high");
    const catLarge = vibeCatalog().find((s) => s.id === "mistral-large-4-0");
    expect(catLarge?.effortLevels).toEqual(["low", "medium", "high"]);
    const stored = await store.read(PROVIDER_ID);
    const storedLarge = stored?.models.find((m: any) => m.id === "mistral-large-4-0") as any;
    expect(storedLarge?.thinkingLevelMap?.high).toBe("high");
  });

  it("blocks same-scope background refresh when effort count stays equal but a previous level disappears", async () => {
    const agentDir = freshDir("t-effort-swap-");
    const store = new InMemoryModelsStore();
    await seedDiskAndStore(agentDir, store, SCOPE_A, [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"]),
    ]);

    // Still 3 levels, but "medium" vanished (replaced by "max").
    const degraded = [makeSpec("mistral-large-4-0", ["low", "high", "max"])];
    const models = createModels({ modelsStore: store });
    const provider = createVibeProvider({
      agentDir,
      queryCatalog: async () => ({ status: "ok", complete: true, scope: SCOPE_A, models: degraded }),
    });
    models.setProvider(provider);

    await models.refresh({ allowNetwork: true });

    const catLarge = vibeCatalog().find((s) => s.id === "mistral-large-4-0");
    expect(catLarge?.effortLevels).toEqual(["low", "medium", "high"]);
    const storedLarge = (await store.read(PROVIDER_ID))?.models.find((m: any) => m.id === "mistral-large-4-0") as any;
    expect(storedLarge?.thinkingLevelMap?.medium).toBe("medium");
  });

  it("blocks same-scope background refresh when effortLevelsKnown regresses from true to false", async () => {
    const agentDir = freshDir("t-effort-unknown-");
    const store = new InMemoryModelsStore();
    await seedDiskAndStore(agentDir, store, SCOPE_A, [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"], true),
      makeSpec("fixed-model", [], true),
    ]);

    // Fixed model regresses effortLevelsKnown true -> false (unknown).
    const degraded = [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"], true),
      makeSpec("fixed-model", [], false),
    ];
    const models = createModels({ modelsStore: store });
    const provider = createVibeProvider({
      agentDir,
      queryCatalog: async () => ({ status: "ok", complete: true, scope: SCOPE_A, models: degraded }),
    });
    models.setProvider(provider);

    await models.refresh({ allowNetwork: true });

    const catFixed = vibeCatalog().find((s) => s.id === "fixed-model");
    expect(catFixed?.effortLevelsKnown).toBe(true);
    const storedFixed = (await store.read(PROVIDER_ID))?.models.find((m: any) => m.id === "fixed-model") as any;
    expect(storedFixed?.effortLevelsKnown).toBe(true);
  });

  it("positive control: allows same-scope background refresh that expands effort levels or upgrades unknown to known", async () => {
    const agentDir = freshDir("t-effort-expand-");
    const store = new InMemoryModelsStore();
    await seedDiskAndStore(agentDir, store, SCOPE_A, [
      makeSpec("mistral-large-4-0", ["low", "medium"], true),
      makeSpec("new-model", [], false),
    ]);

    const expanded = [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"], true),
      makeSpec("new-model", ["off", "high"], true),
    ];
    const models = createModels({ modelsStore: store });
    const provider = createVibeProvider({
      agentDir,
      queryCatalog: async () => ({ status: "ok", complete: true, scope: SCOPE_A, models: expanded }),
    });
    models.setProvider(provider);

    await models.refresh({ allowNetwork: true });

    expect(vibeCatalog().find((s) => s.id === "mistral-large-4-0")?.effortLevels).toEqual(["low", "medium", "high"]);
    expect(vibeCatalog().find((s) => s.id === "new-model")?.effortLevels).toEqual(["off", "high"]);
    expect(vibeCatalog().find((s) => s.id === "new-model")?.effortLevelsKnown).toBe(true);
    const stored = await store.read(PROVIDER_ID);
    expect((stored?.models.find((m: any) => m.id === "mistral-large-4-0") as any)?.thinkingLevelMap?.high).toBe("high");
  });

  it("positive control: forced refresh replaces shrunk effort metadata verbatim within same scope", async () => {
    const agentDir = freshDir("t-effort-force-");
    const store = new InMemoryModelsStore();
    await seedDiskAndStore(agentDir, store, SCOPE_A, [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"]),
    ]);

    const smallerEfforts = [makeSpec("mistral-large-4-0", ["low", "medium"])];
    const models = createModels({ modelsStore: store });
    const provider = createVibeProvider({
      agentDir,
      queryCatalog: async () => ({ status: "ok", complete: true, scope: SCOPE_A, models: smallerEfforts }),
    });
    models.setProvider(provider);

    await models.refresh({ allowNetwork: true, force: true });

    expect(vibeCatalog().find((s) => s.id === "mistral-large-4-0")?.effortLevels).toEqual(["low", "medium"]);
    const storedLarge = (await store.read(PROVIDER_ID))?.models.find((m: any) => m.id === "mistral-large-4-0") as any;
    expect(storedLarge?.thinkingLevelMap?.high).toBeNull();
  });

  it("positive control: background refresh on a switched attested scope replaces effort metadata verbatim", async () => {
    const agentDir = freshDir("t-effort-switch-");
    const store = new InMemoryModelsStore();
    await seedDiskAndStore(agentDir, store, SCOPE_A, [
      makeSpec("mistral-large-4-0", ["low", "medium", "high"]),
    ]);

    const scopeBEfforts = [makeSpec("mistral-large-4-0", ["low"])];
    const models = createModels({ modelsStore: store });
    const provider = createVibeProvider({
      agentDir,
      queryCatalog: async () => ({ status: "ok", complete: true, scope: SCOPE_B, models: scopeBEfforts }),
    });
    models.setProvider(provider);

    await models.refresh({ allowNetwork: true });

    expect(vibeCatalog().find((s) => s.id === "mistral-large-4-0")?.effortLevels).toEqual(["low"]);
    const stored = await store.read(PROVIDER_ID);
    expect(stored?.etag).toBe(serializeVibeScope(SCOPE_B));
    expect((stored?.models.find((m: any) => m.id === "mistral-large-4-0") as any)?.thinkingLevelMap?.high).toBeNull();
  });
});
