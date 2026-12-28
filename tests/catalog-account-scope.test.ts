/**
 * Account-scoped catalog behavior. These tests describe how a stored model
 * list is tied to the account and endpoint that produced it: a stored list
 * may be reused only for the same scope, a scope change hides the previous
 * list until the new catalog loads, and a forced catalog shrink is reported
 * with the exact model ids that disappeared.
 */
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, InMemoryModelsStore } from "@earendil-works/pi-ai";
import * as catalogMod from "../src/catalog.js";
import * as discoveryMod from "../src/model-discovery.js";
import * as procMod from "../src/process-manager.js";

const PROVIDER_ID = "mistral-vibe";
const ONE = "a-only-one";
const TWO = "a-only-two";
const THREE = "a-only-three";
const B_ONLY = "b-only";
const LOCKED = "a-locked";

type Scope = {
  endpoint: string;
  accountId: string;
  workspaceId: string | null;
  organizationId: string | null;
};

const ENDPOINT_SHARED = "https://api.mistral.ai/v1";
const scopeAAtPath: Scope = { endpoint: "/a/v1", accountId: "acct-a", workspaceId: "ws-a", organizationId: "org-a" };
const scopeBAtPath: Scope = { endpoint: "/b/v1", accountId: "acct-b", workspaceId: "ws-b", organizationId: "org-b" };
const scopeA: Scope = { endpoint: ENDPOINT_SHARED, accountId: "acct-a", workspaceId: "ws-a", organizationId: "org-a" };
const scopeB: Scope = { endpoint: ENDPOINT_SHARED, accountId: "acct-b", workspaceId: "ws-b", organizationId: "org-b" };

const LEVELS: Record<string, string[]> = {
  [ONE]: ["off", "high"],
  [TWO]: ["medium", "max"],
  [THREE]: ["low", "high"],
  [B_ONLY]: ["low", "medium"],
};

const tempDirs: string[] = [];
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function appModel(alias: string, displayName: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    alias,
    displayName,
    maxContextLength: 1_048_576,
    autoCompactThreshold: 400_000,
    supportsImages: true,
    thinkingLevels: ["low", "medium", "high"],
    requires: null,
    source: "catalog",
    ...overrides,
  };
}

function lockedModel(): Record<string, unknown> {
  return {
    alias: LOCKED,
    displayName: "A Locked",
    maxContextLength: 1_048_576,
    autoCompactThreshold: 400_000,
    supportsImages: true,
    thinkingLevels: ["low"],
    requires: { kind: "higher_plan" },
    source: "catalog",
  };
}

function piModelFor(id: string): Record<string, unknown> {
  const levels = LEVELS[id] ?? ["low"];
  const map: Record<string, string | null> = {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  };
  for (const level of levels) map[level] = level;
  return {
    id,
    name: id,
    api: PROVIDER_ID,
    provider: PROVIDER_ID,
    baseUrl: "pi-mistral-vibe-tether",
    reasoning: levels.length > 0,
    thinkingLevelMap: map,
    input: ["text", "image"],
    contextWindow: 384_000,
    maxTokens: 262_144,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function manualScopeEtag(scope: Scope): string {
  return (
    "vibe-scope:v1:" +
    JSON.stringify({
      endpoint: scope.endpoint,
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      organizationId: scope.organizationId,
    })
  );
}

function writeStoreFile(agentDir: string, entry: Record<string, unknown>): void {
  writeFileSync(join(agentDir, "models-store.json"), JSON.stringify({ [PROVIDER_ID]: entry }));
}

async function seedWarm(
  store: InMemoryModelsStore,
  agentDir: string,
  scope: Scope,
  ids: string[] = [ONE, TWO],
): Promise<string> {
  const models = ids.map((id) => piModelFor(id));
  const checkedAt = Date.now();
  const etag = manualScopeEtag(scope);
  await store.write(PROVIDER_ID, { models: models as any, checkedAt, etag });
  writeStoreFile(agentDir, { models, checkedAt, etag });
  return etag;
}

function identityFor(scope: Scope): Record<string, unknown> | null {
  if (scope.workspaceId === null || scope.organizationId === null) return null;
  return {
    id: scope.accountId,
    workspace: { id: scope.workspaceId, name: `Workspace ${scope.workspaceId}` },
    organization: { id: scope.organizationId, name: `Organization ${scope.organizationId}` },
  };
}

type FakeOptions = {
  logPath: string;
  signedIn: boolean;
  apiBase: string;
  identity: unknown;
  identityError?: boolean;
  models: unknown[];
};

function fakeScript(opts: FakeOptions): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const logPath = ${JSON.stringify(opts.logPath)};
const signedIn = ${opts.signedIn ? "true" : "false"};
const apiBase = ${JSON.stringify(opts.apiBase)};
const identity = ${JSON.stringify(opts.identity)};
const identityError = ${opts.identityError ? "true" : "false"};
const models = ${JSON.stringify(opts.models)};
function log(entry){ try{ fs.appendFileSync(logPath, JSON.stringify(entry)+"\\n"); }catch{} }
function send(obj){ log({dir:"out", msg:obj}); try{ process.stdout.write(JSON.stringify(obj)+"\\n"); }catch{} }
const rl = createInterface({ input: process.stdin });
rl.on("line", (line)=>{
  let msg; try{ msg=JSON.parse(line);}catch{ return; }
  log({dir:"in", msg});
  if(!msg.method) return;
  if(msg.id===undefined||msg.id===null) return;
  const id=msg.id;
  if(msg.method==="initialize"){
    send({jsonrpc:"2.0", id, result:{ protocolVersion:1, capabilities:{}, serverInfo:{name:"vibe-app-server", version:"3.1.5"} }});
  } else if(msg.method==="setup/status"){
    if(signedIn) send({jsonrpc:"2.0", id, result:{ provider:{name:"mistral", apiBase}, hasApiKey:true, activeCredentialSource:"env", mistralActiveCredentialSource:"env" }});
    else send({jsonrpc:"2.0", id, result:{ provider:{name:"mistral", apiBase}, hasApiKey:false, activeCredentialSource:null, mistralActiveCredentialSource:null }});
  } else if(msg.method==="session/start"){
    send({jsonrpc:"2.0", id, result:{ state:{ session:{ id:"sess-1" } } }});
  } else if(msg.method==="identity/read"){
    if(identityError) send({jsonrpc:"2.0", id, error:{code:-32000, message:"identity unavailable"}});
    else send({jsonrpc:"2.0", id, result:{ identity }});
  } else if(msg.method==="config/read"){
    send({jsonrpc:"2.0", id, result:{ config: { models } }});
  } else {
    send({jsonrpc:"2.0", id, error:{code:-32601, message:"unsupported "+msg.method}});
  }
});
process.on("SIGTERM", ()=>process.exit(0));
`;
}

function installFake(opts: FakeOptions): void {
  const dir = freshDir("t-fake-app-");
  const bin = join(dir, "vibe-app-server");
  writeFileSync(bin, fakeScript(opts));
  chmodSync(bin, 0o755);
  const envName = ((procMod as any).APP_SERVER_ENV as string | undefined) ?? "PI_MISTRAL_VIBE_TETHER_APP_SERVER";
  process.env[envName] = bin;
  process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"] = bin;
}

function freshLog(): { dir: string; logPath: string } {
  const dir = freshDir("t-app-log-");
  const logPath = join(dir, "frames.jsonl");
  writeFileSync(logPath, "");
  return { dir, logPath };
}

function readLogEntries(logPath: string): any[] {
  if (!existsSync(logPath)) return [];
  const out: any[] = [];
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* partial last line */
    }
  }
  return out;
}

function inboundMethods(logPath: string): string[] {
  return readLogEntries(logPath)
    .filter((e) => e.dir === "in")
    .map((e) => e.msg?.method)
    .filter((m) => typeof m === "string");
}

function inboundEntry(logPath: string, method: string): any | undefined {
  return readLogEntries(logPath).find((e) => e.dir === "in" && e.msg?.method === method);
}

function aCatalog(): unknown[] {
  return [
    appModel(ONE, "A Only One", { thinkingLevels: ["off", "high"], source: "catalog" }),
    appModel(TWO, "A Only Two", { thinkingLevels: ["medium", "max"], source: "catalog" }),
    lockedModel(),
  ];
}

function aCatalogExpanded(): unknown[] {
  return [
    appModel(ONE, "A Only One", { thinkingLevels: ["off", "high"], source: "catalog" }),
    appModel(TWO, "A Only Two", { thinkingLevels: ["medium", "max"], source: "catalog" }),
    appModel(THREE, "A Only Three", { thinkingLevels: ["low", "high"], source: "catalog" }),
  ];
}

function aLocalFallback(): unknown[] {
  return [
    appModel(ONE, "A Only One", { thinkingLevels: ["off", "high"], source: "local" }),
    appModel(TWO, "A Only Two", { thinkingLevels: ["medium", "max"], source: "local" }),
  ];
}

function bCatalogSmaller(): unknown[] {
  return [appModel(B_ONLY, "B Only", { thinkingLevels: ["low", "medium"], source: "catalog" })];
}

function aSmallerCatalog(): unknown[] {
  return [appModel(ONE, "A Only One", { thinkingLevels: ["off", "high"], source: "catalog" })];
}

function restart(store: InMemoryModelsStore, agentDir: string): { models: any; provider: any; notices: string[] } {
  const makeProvider = (discoveryMod as any).createVibeProvider;
  expect(typeof makeProvider).toBe("function");
  const notices: string[] = [];
  const models = createModels({ modelsStore: store });
  const provider = makeProvider({ agentDir, onNotice: (message: string) => notices.push(String(message)) });
  expect(provider).toBeDefined();
  models.setProvider(provider);
  return { models, provider, notices };
}

async function availableIds(models: any): Promise<string[]> {
  const avail = await models.getAvailable(PROVIDER_ID);
  return avail.map((m: any) => m.id as string);
}

function providerIds(provider: any): string[] {
  return provider.getModels().map((m: any) => m.id as string);
}

async function storedIds(store: InMemoryModelsStore): Promise<string[]> {
  const stored = await store.read(PROVIDER_ID);
  return (stored?.models ?? []).map((m: any) => m.id as string);
}

async function storedScope(store: InMemoryModelsStore): Promise<Scope> {
  const stored = await store.read(PROVIDER_ID);
  expect(stored).toBeDefined();
  const parse = (discoveryMod as any).parseVibeScope;
  expect(typeof parse).toBe("function");
  const parsed = parse((stored as any)?.etag);
  expect(parsed).toEqual(expect.objectContaining({}));
  return parsed as Scope;
}

function effortLevelsOf(id: string): readonly string[] {
  const spec = (catalogMod as any).vibeCatalog().find((s: any) => s.id === id);
  expect(spec).toBeDefined();
  return spec.effortLevels as readonly string[];
}

function thinkingMapOf(provider: any, id: string): Record<string, unknown> {
  const model = provider.getModels().find((m: any) => m.id === id);
  expect(model).toBeDefined();
  return model.thinkingLevelMap as Record<string, unknown>;
}

afterEach(async () => {
  delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
  delete process.env["VIBE_HOME"];
  delete process.env["PI_CODING_AGENT_DIR"];
  try {
    await (procMod as any).killAllProcesses?.();
  } catch {
    /* best-effort */
  }
  try {
    (catalogMod as any).setVibeCatalog?.([]);
  } catch {
    /* best-effort */
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

/* Scope helpers */

describe("scope helpers", () => {
  it("exports the scope etag prefix", () => {
    expect((discoveryMod as any).VIBE_SCOPE_ETAG_PREFIX).toBe("vibe-scope:v1:");
  });

  it("serializes a scope with a normalized endpoint", () => {
    const fn = (discoveryMod as any).serializeVibeScope;
    expect(typeof fn).toBe("function");
    const text = fn({ endpoint: "  https://api.mistral.ai/v1///  ", accountId: "acct-a", workspaceId: "ws-a", organizationId: null });
    expect(text).toBe(
      'vibe-scope:v1:{"endpoint":"https://api.mistral.ai/v1","accountId":"acct-a","workspaceId":"ws-a","organizationId":null}',
    );
    const pathText = fn({ endpoint: "/a/v1/", accountId: "acct-a", workspaceId: null, organizationId: "org-a" });
    expect(pathText).toBe('vibe-scope:v1:{"endpoint":"/a/v1","accountId":"acct-a","workspaceId":null,"organizationId":"org-a"}');
  });

  it("parses a valid scoped etag", () => {
    const fn = (discoveryMod as any).parseVibeScope;
    expect(typeof fn).toBe("function");
    expect(fn(manualScopeEtag(scopeA))).toEqual(scopeA);
    expect(fn(manualScopeEtag(scopeBAtPath))).toEqual(scopeBAtPath);
  });

  it("returns undefined for missing, empty, non-string, malformed or incomplete etags", () => {
    const fn = (discoveryMod as any).parseVibeScope;
    expect(typeof fn).toBe("function");
    const bad: unknown[] = [
      undefined,
      null,
      "",
      42,
      {},
      "not-a-scope",
      "vibe-scope:v1:",
      "vibe-scope:v1:not-json",
      "vibe-scope:v1:{}",
      "vibe-scope:v1:" + JSON.stringify({ accountId: "acct-a", workspaceId: null, organizationId: null }),
      "vibe-scope:v1:" + JSON.stringify({ endpoint: ENDPOINT_SHARED, workspaceId: null, organizationId: null }),
      "vibe-scope:v1:" + JSON.stringify({ endpoint: ENDPOINT_SHARED, accountId: "acct-a", organizationId: null }),
      "vibe-scope:v1:" + JSON.stringify({ endpoint: ENDPOINT_SHARED, accountId: "acct-a", workspaceId: 42, organizationId: null }),
      "vibe-scope:v1:" + JSON.stringify({ endpoint: ENDPOINT_SHARED, accountId: "acct-a", workspaceId: null, organizationId: { id: "org-a" } }),
      "other:v1:" + JSON.stringify(scopeA),
    ];
    for (const value of bad) {
      expect(fn(value), `parse should reject ${JSON.stringify(value)}`).toBeUndefined();
    }
  });

  it("compares scopes strictly across all four fields", () => {
    const fn = (discoveryMod as any).scopesEqual;
    expect(typeof fn).toBe("function");
    expect(fn(scopeA, { ...scopeA })).toBe(true);
    expect(fn(scopeA, scopeA)).toBe(true);
    expect(fn(scopeA, { ...scopeA, endpoint: "/b/v1" })).toBe(false);
    expect(fn(scopeA, { ...scopeA, accountId: "acct-b" })).toBe(false);
    expect(fn(scopeA, { ...scopeA, workspaceId: null })).toBe(false);
    expect(fn(scopeA, { ...scopeA, organizationId: null })).toBe(false);
    expect(fn(scopeA, scopeB)).toBe(false);
    expect(fn(undefined, scopeA)).toBe(false);
    expect(fn(scopeA, undefined)).toBe(false);
    expect(fn(undefined, undefined)).toBe(false);
  });
});

/* Unscoped or legacy stored lists */

describe("unscoped stored lists fail closed", () => {
  it("readStartupModels returns no models when the store entry has no etag", () => {
    const fn = (discoveryMod as any).readStartupModels;
    expect(typeof fn).toBe("function");
    const agentDir = freshDir("t-agent-");
    writeStoreFile(agentDir, { models: [piModelFor(ONE), piModelFor(TWO)], checkedAt: Date.now() });
    expect(fn(agentDir)).toEqual([]);
  });

  it("readStartupModels returns no models when the store entry etag is invalid", () => {
    const fn = (discoveryMod as any).readStartupModels;
    expect(typeof fn).toBe("function");
    for (const etag of ["garbage", "vibe-scope:v1:not-json", "vibe-scope:v1:{}"]) {
      const agentDir = freshDir("t-agent-");
      writeStoreFile(agentDir, { models: [piModelFor(ONE), piModelFor(TWO)], checkedAt: Date.now(), etag });
      expect(fn(agentDir), `etag ${etag} should not restore`).toEqual([]);
    }
  });

  it("readStartupModels restores models when the store entry carries a valid scope etag", () => {
    const fn = (discoveryMod as any).readStartupModels;
    expect(typeof fn).toBe("function");
    const agentDir = freshDir("t-agent-");
    writeStoreFile(agentDir, {
      models: [piModelFor(ONE), piModelFor(TWO)],
      checkedAt: Date.now(),
      etag: manualScopeEtag(scopeA),
    });
    const specs = fn(agentDir);
    expect(specs.map((s: any) => s.id)).toEqual([ONE, TWO]);
    expect(specs.find((s: any) => s.id === ONE)?.effortLevels).toEqual(["off", "high"]);
    expect(specs.find((s: any) => s.id === TWO)?.effortLevels).toEqual(["medium", "max"]);
  });

  it("offline refresh publishes no models when the models store holds an unscoped entry", async () => {
    const store = new InMemoryModelsStore();
    await store.write(PROVIDER_ID, { models: [piModelFor(ONE), piModelFor(TWO)] as any, checkedAt: Date.now() });
    const agentDir = freshDir("t-agent-");
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    await models.refresh({ allowNetwork: false });
    expect(providerIds(provider)).toEqual([]);
    expect(await availableIds(models)).toEqual([]);
    expect((catalogMod as any).vibeCatalog()).toEqual([]);
  });
});

/* Scope attestation through the app server */

describe("queryVibeCatalog scope attestation", () => {
  it("returns ok with the attested scope when signed in, the catalog loads and identity is attested", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aCatalog() });
    const result = await queryFn({ refresh: true });
    expect(result.status).toBe("ok");
    expect(result.scope).toEqual(scopeA);
    expect(result.models.map((m: any) => m.id)).toEqual([ONE, TWO]);
    expect(result.models.some((m: any) => m.id === LOCKED)).toBe(false);
    expect(result.models.find((m: any) => m.id === ONE)?.effortLevels).toEqual(["off", "high"]);
    expect(result.models.find((m: any) => m.id === TWO)?.effortLevels).toEqual(["medium", "max"]);
    const methods = inboundMethods(logPath);
    expect(methods).toEqual(expect.arrayContaining(["initialize", "initialized", "setup/status", "session/start", "identity/read", "config/read"]));
    expect(inboundEntry(logPath, "session/start")?.msg?.params?.kind).toBe("ephemeral");
    expect(inboundEntry(logPath, "initialize")?.msg?.params?.clientInfo?.entrypoint).toBe("cli");
  });

  it("returns catalog_failed with the scope preserved when only fallback rows load", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aLocalFallback() });
    const result = await queryFn({ refresh: true });
    expect(result.status).toBe("catalog_failed");
    expect(result.scope).toEqual(scopeA);
    expect(inboundEntry(logPath, "session/start")?.msg?.params?.kind).toBe("ephemeral");
  });

  it("returns unverified_scope when identity is null", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: null, models: aCatalog() });
    const result = await queryFn({ refresh: true });
    expect(result.status).toBe("unverified_scope");
  });

  it("returns unverified_scope when identity cannot be read", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), identityError: true, models: aCatalog() });
    const result = await queryFn({ refresh: true });
    expect(result.status).toBe("unverified_scope");
  });

  it("returns signed_out without starting a session or reading identity when signed out", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: false, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aCatalog() });
    const result = await queryFn({ refresh: true });
    expect(result.status).toBe("signed_out");
    const methods = inboundMethods(logPath);
    expect(methods).toEqual(expect.arrayContaining(["initialize", "initialized", "setup/status"]));
    expect(methods).not.toContain("session/start");
    expect(methods).not.toContain("identity/read");
    expect(methods).not.toContain("config/read");
  });
});

/* Account scope restart behavior */

describe("account scope restart behavior", () => {
  it("cold signed out forced refresh offers no models and points to the sign-in command", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: false, apiBase: scopeA.endpoint, identity: null, models: [] });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true, force: true });
    expect(await availableIds(models)).toEqual([]);
    expect(providerIds(provider)).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
    expect(result.errors.get(PROVIDER_ID)?.message ?? "").toMatch(/\/vibe-login/);
  });

  it("account A populated by a background refresh stores A scope and exact levels", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aCatalog() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true });
    expect(result.errors.get(PROVIDER_ID)).toBeUndefined();
    expect(await availableIds(models)).toEqual([ONE, TWO]);
    expect(providerIds(provider)).toEqual([ONE, TWO]);
    expect(providerIds(provider)).not.toContain(LOCKED);
    expect(thinkingMapOf(provider, ONE)).toMatchObject({ off: "off", high: "high", low: null, medium: null, max: null });
    expect(thinkingMapOf(provider, TWO)).toMatchObject({ medium: "medium", max: "max", off: null, low: null, high: null });
    expect(effortLevelsOf(ONE)).toEqual(["off", "high"]);
    expect(effortLevelsOf(TWO)).toEqual(["medium", "max"]);
    expect(await storedIds(store)).toEqual([ONE, TWO]);
    expect(await storedScope(store)).toEqual(scopeA);
  });

  it("switching to a different endpoint where the new catalog fails hides the previous list on background refresh", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeAAtPath);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeBAtPath.endpoint, identity: identityFor(scopeBAtPath), models: aLocalFallback() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider, notices } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true });
    expect(await availableIds(models)).toEqual([]);
    expect(providerIds(provider)).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
    const message = result.errors.get(PROVIDER_ID)?.message ?? "";
    expect(message).toMatch(/account|endpoint/i);
    expect(message).toMatch(/switch|changed|different/i);
    expect(message).toMatch(/catalog/i);
    expect(message).toMatch(/could not|failed|unable/i);
    expect(message).toMatch(/hidden|removed|cleared|not available|not shown/i);
    const joined = notices.join("\n");
    expect(joined).toMatch(/account|endpoint/i);
    expect(joined).toMatch(/switch|changed|different/i);
    expect(joined).toMatch(/catalog/i);
  });

  it("switching account on the same endpoint where the new catalog fails hides the previous list on background refresh", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeB.endpoint, identity: identityFor(scopeB), models: aLocalFallback() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider, notices } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true });
    expect(await availableIds(models)).toEqual([]);
    expect(providerIds(provider)).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
    const message = result.errors.get(PROVIDER_ID)?.message ?? "";
    expect(message).toMatch(/account|endpoint/i);
    expect(message).toMatch(/switch|changed|different/i);
    expect(message).toMatch(/catalog/i);
    expect(message).toMatch(/could not|failed|unable/i);
    expect(message).toMatch(/hidden|removed|cleared|not available|not shown/i);
    expect(notices.join("\n")).toMatch(/catalog/i);
  });

  it("switching to a different endpoint with a smaller complete catalog replaces the previous list on background refresh", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeAAtPath);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeBAtPath.endpoint, identity: identityFor(scopeBAtPath), models: bCatalogSmaller() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    await models.refresh({ allowNetwork: true });
    expect(await availableIds(models)).toEqual([B_ONLY]);
    expect(providerIds(provider)).toEqual([B_ONLY]);
    expect(thinkingMapOf(provider, B_ONLY)).toMatchObject({ low: "low", medium: "medium", off: null, high: null });
    expect(effortLevelsOf(B_ONLY)).toEqual(["low", "medium"]);
    expect(await storedIds(store)).toEqual([B_ONLY]);
    expect(await storedScope(store)).toEqual(scopeBAtPath);
  });

  it("switching account on the same endpoint with a smaller complete catalog replaces the previous list on background refresh", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeB.endpoint, identity: identityFor(scopeB), models: bCatalogSmaller() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    await models.refresh({ allowNetwork: true });
    expect(await availableIds(models)).toEqual([B_ONLY]);
    expect(providerIds(provider)).toEqual([B_ONLY]);
    expect(effortLevelsOf(B_ONLY)).toEqual(["low", "medium"]);
    expect(await storedIds(store)).toEqual([B_ONLY]);
    expect(await storedScope(store)).toEqual(scopeB);
  });

  it("warm logout on forced refresh clears the previous list and points to the sign-in command", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: false, apiBase: scopeA.endpoint, identity: null, models: [] });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true, force: true });
    expect(await availableIds(models)).toEqual([]);
    expect(providerIds(provider)).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
    expect(result.errors.get(PROVIDER_ID)?.message ?? "").toMatch(/\/vibe-login/);
  });

  it("warm logout on background refresh clears the previous list and points to the sign-in command", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: false, apiBase: scopeA.endpoint, identity: null, models: [] });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true });
    expect(await availableIds(models)).toEqual([]);
    expect(providerIds(provider)).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
    expect(result.errors.get(PROVIDER_ID)?.message ?? "").toMatch(/\/vibe-login/);
  });

  it("same account catalog failure on background refresh keeps the last good list", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aLocalFallback() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true });
    expect(result.errors.get(PROVIDER_ID)).toBeUndefined();
    expect(await availableIds(models)).toEqual([ONE, TWO]);
    expect(providerIds(provider)).toEqual([ONE, TWO]);
    expect(thinkingMapOf(provider, ONE)).toMatchObject({ off: "off", high: "high" });
    expect(thinkingMapOf(provider, TWO)).toMatchObject({ medium: "medium", max: "max" });
    expect(await storedIds(store)).toEqual([ONE, TWO]);
    expect(await storedScope(store)).toEqual(scopeA);
  });

  it("same account catalog failure on forced refresh keeps the last good list and reports the failure", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aLocalFallback() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true, force: true });
    expect(await availableIds(models)).toEqual([ONE, TWO]);
    expect(providerIds(provider)).toEqual([ONE, TWO]);
    expect(await storedIds(store)).toEqual([ONE, TWO]);
    expect(await storedScope(store)).toEqual(scopeA);
    const message = result.errors.get(PROVIDER_ID)?.message ?? "";
    expect(message).toMatch(/catalog/i);
    expect(message).toMatch(/fail|fetch/i);
  });

  it("unverified scope with fallback rows preserves the last-good list on background refresh", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: null, models: aLocalFallback() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true });
    expect(result.errors.get(PROVIDER_ID)).toBeUndefined();
    expect(await availableIds(models)).toEqual([ONE, TWO]);
    expect(providerIds(provider)).toEqual([ONE, TWO]);
    expect(await storedIds(store)).toEqual([ONE, TWO]);
    expect(await storedScope(store)).toEqual(scopeA);
  });

  it("unverified scope with catalog rows preserves the last-good list on background refresh", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: null, models: aCatalog() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true });
    expect(result.errors.get(PROVIDER_ID)).toBeUndefined();
    expect(await availableIds(models)).toEqual([ONE, TWO]);
    expect(providerIds(provider)).toEqual([ONE, TWO]);
    expect(await storedIds(store)).toEqual([ONE, TWO]);
    expect(await storedScope(store)).toEqual(scopeA);
  });
});

/* Forced shrink reporting */

describe("forced shrink reporting", () => {
  it("background refresh never shrinks within the same scope and emits no removed-model notice", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA, [ONE, TWO]);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aSmallerCatalog() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider, notices } = restart(store, agentDir);
    await models.refresh({ allowNetwork: true });
    expect(await availableIds(models)).toEqual([ONE, TWO]);
    expect(providerIds(provider)).toEqual([ONE, TWO]);
    expect(await storedIds(store)).toEqual([ONE, TWO]);
    expect(await storedScope(store)).toEqual(scopeA);
    expect(notices.some((n) => /removed/i.test(n))).toBe(false);
  });

  it("forced refresh accepts a smaller same-scope catalog and names the removed model", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA, [ONE, TWO]);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aSmallerCatalog() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider, notices } = restart(store, agentDir);
    const result = await models.refresh({ allowNetwork: true, force: true });
    expect(result.errors.get(PROVIDER_ID)).toBeUndefined();
    expect(await availableIds(models)).toEqual([ONE]);
    expect(providerIds(provider)).toEqual([ONE]);
    expect(await storedIds(store)).toEqual([ONE]);
    expect(await storedScope(store)).toEqual(scopeA);
    const removedNotice = notices.find((n) => n.includes(TWO));
    expect(removedNotice).toBeDefined();
    expect(removedNotice).not.toContain(ONE);
  });

  it("forced refresh removing several models names each removed model", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA, [ONE, TWO, THREE]);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aSmallerCatalog() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider, notices } = restart(store, agentDir);
    await models.refresh({ allowNetwork: true, force: true });
    expect(await availableIds(models)).toEqual([ONE]);
    expect(providerIds(provider)).toEqual([ONE]);
    expect(await storedIds(store)).toEqual([ONE]);
    const removedNotice = notices.find((n) => n.includes(TWO) && n.includes(THREE));
    expect(removedNotice).toBeDefined();
    expect(removedNotice).not.toContain(ONE);
  });

  it("forced refresh with the same models emits no removed-model notice", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA, [ONE, TWO]);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aCatalog() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider, notices } = restart(store, agentDir);
    await models.refresh({ allowNetwork: true, force: true });
    expect(await availableIds(models)).toEqual([ONE, TWO]);
    expect(providerIds(provider)).toEqual([ONE, TWO]);
    expect(notices.some((n) => /removed/i.test(n))).toBe(false);
  });

  it("forced refresh with an expanded catalog emits no removed-model notice", async () => {
    const store = new InMemoryModelsStore();
    const agentDir = freshDir("t-agent-");
    await seedWarm(store, agentDir, scopeA, [ONE, TWO]);
    const { logPath } = freshLog();
    installFake({ logPath, signedIn: true, apiBase: scopeA.endpoint, identity: identityFor(scopeA), models: aCatalogExpanded() });
    (catalogMod as any).setVibeCatalog?.([]);
    const { models, provider, notices } = restart(store, agentDir);
    await models.refresh({ allowNetwork: true, force: true });
    expect(await availableIds(models)).toEqual([ONE, TWO, THREE]);
    expect(providerIds(provider)).toEqual([ONE, TWO, THREE]);
    expect(await storedIds(store)).toEqual([ONE, TWO, THREE]);
    expect(notices.some((n) => /removed/i.test(n))).toBe(false);
  });
});
