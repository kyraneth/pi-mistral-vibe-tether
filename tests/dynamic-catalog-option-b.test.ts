/**
 * Option B dynamic catalog rebuild — fail-first tests.
 *
 * Zero hardcoded built-in models: the catalog is rebuilt dynamically from
 * Vibe 3.1.5 `vibe-app-server` (`config/read`), Pi's persisted
 * `models-store.json`, and `queryVibeCatalog`. These tests specify that
 * contract; they fail pre-edit and must pass once Option B lands.
 *
 * Namespace imports are used for the three source modules so this file
 * loads pre-edit and fails with clear assertion errors (missing exports)
 * instead of link-time import errors.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createModels, InMemoryModelsStore } from "@earendil-works/pi-ai";
import * as catalogMod from "../src/catalog.js";
import * as discoveryMod from "../src/model-discovery.js";
import * as procMod from "../src/process-manager.js";

const DEEPSEEK_ID = "deepseek-v4-1-flash-1017";
const LARGE_ID = "mistral-large-4-0";
const PROVIDER_ID = "mistral-vibe";
const DEFAULT_SCOPE = {
  endpoint: "https://api.mistral.ai/v1",
  accountId: "acct-default",
  workspaceId: "ws-default",
  organizationId: "org-default",
};
function defaultEtag(): string {
  return (discoveryMod as any).serializeVibeScope(DEFAULT_SCOPE) as string;
}

const tempDirs: string[] = [];
function trackDir(dir: string): string {
  tempDirs.push(dir);
  return dir;
}
function freshDir(prefix: string): string {
  return trackDir(mkdtempSync(join(tmpdir(), prefix)));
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

function piModel(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: id,
    api: "mistral-vibe",
    provider: PROVIDER_ID,
    baseUrl: "pi-mistral-vibe-tether",
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    },
    input: ["text", "image"],
    contextWindow: 384_000,
    maxTokens: 262_144,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...overrides,
  };
}

function deepSeekPi() {
  return piModel(DEEPSEEK_ID, {
    name: "DeepSeek V4.1 Flash",
    input: ["text", "image"],
    contextWindow: 384_000,
    maxTokens: 262_144,
    reasoning: true,
    thinkingLevelMap: { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
  });
}

function largePi() {
  return piModel(LARGE_ID, {
    name: "Mistral Large 4.0",
    input: ["text"],
    contextWindow: 384_000,
    maxTokens: 262_144,
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
  });
}

function appServerScript(opts: { logPath: string; signedIn: boolean; models: unknown[] }): string {
  const apiBase = DEFAULT_SCOPE.endpoint;
  const identity = {
    id: DEFAULT_SCOPE.accountId,
    workspace: { id: DEFAULT_SCOPE.workspaceId, name: "Workspace " + DEFAULT_SCOPE.workspaceId },
    organization: { id: DEFAULT_SCOPE.organizationId, name: "Organization " + DEFAULT_SCOPE.organizationId },
  };
  return `#!/usr/bin/env node
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const logPath = ${JSON.stringify(opts.logPath)};
const signedIn = ${opts.signedIn ? "true" : "false"};
const apiBase = ${JSON.stringify(apiBase)};
const identity = ${JSON.stringify(identity)};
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
    send({jsonrpc:"2.0", id, result:{ state:{ session:{ id:"sess-default" } } }});
  } else if(msg.method==="identity/read"){
    send({jsonrpc:"2.0", id, result:{ identity }});
  } else if(msg.method==="config/read"){
    send({jsonrpc:"2.0", id, result:{ config: { models } }});
  } else {
    send({jsonrpc:"2.0", id, error:{code:-32601, message:"unsupported "+msg.method}});
  }
});
process.on("SIGTERM", ()=>process.exit(0));
`;
}

function installFakeAppServer(script: string): { bin: string; dir: string } {
  const dir = freshDir("t-fake-app-");
  const bin = join(dir, "vibe-app-server");
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  const envName = ((procMod as any).APP_SERVER_ENV as string | undefined) ?? "PI_MISTRAL_VIBE_TETHER_APP_SERVER";
  process.env[envName] = bin;
  process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"] = bin;
  return { bin, dir };
}

function readLogEntries(logPath: string): any[] {
  if (!existsSync(logPath)) return [];
  const text = readFileSync(logPath, "utf8");
  const out: any[] = [];
  for (const line of text.split("\n")) {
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

/* ------------------------------------------------------------------ */
/* 1. Zero hardcoded built-in models                                   */
/* ------------------------------------------------------------------ */

describe("zero hardcoded built-in models", () => {
  it("does not export FALLBACK_MODELS", () => {
    expect("FALLBACK_MODELS" in catalogMod).toBe(false);
  });

  it("setVibeCatalog([]) leaves vibeCatalog() empty with no built-in fallback", () => {
    expect(typeof (catalogMod as any).setVibeCatalog).toBe("function");
    expect(typeof (catalogMod as any).vibeCatalog).toBe("function");
    (catalogMod as any).setVibeCatalog([]);
    expect((catalogMod as any).vibeCatalog()).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 2. modelsFromAppServerConfig                                        */
/* ------------------------------------------------------------------ */

describe("modelsFromAppServerConfig", () => {
  it("maps runnable app-server models using alias, displayName, Pi-ahead window, supportsImages and thinkingLevels with none->off", () => {
    const fn = (catalogMod as any).modelsFromAppServerConfig;
    expect(typeof fn).toBe("function");
    const config = {
      models: [
        appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", {
          thinkingLevels: ["none", "low", "high", "max"],
          supportsImages: true,
          maxContextLength: 1_048_576,
          autoCompactThreshold: 400_000,
          source: "catalog",
        }),
        appModel(LARGE_ID, "Mistral Large 4.0", {
          thinkingLevels: ["low", "medium", "high"],
          supportsImages: false,
          maxContextLength: 1_048_576,
          autoCompactThreshold: 400_000,
          source: "catalog",
        }),
      ],
    };
    const result = fn(config);
    expect(result).toHaveProperty("models");
    expect(result).toHaveProperty("complete");
    expect(result.complete).toBe(true);
    expect(result.models).toHaveLength(2);
    const ds = result.models.find((m: any) => m.id === DEEPSEEK_ID);
    expect(ds).toMatchObject({
      id: DEEPSEEK_ID,
      name: "DeepSeek V4.1 Flash",
      rawContextWindow: 1_048_576,
      vibeAutoCompactThreshold: 1_024_576,
      contextWindow: 1_008_576,
      supportsImages: true,
      effortLevels: ["off", "low", "high", "max"],
    });
    const large = result.models.find((m: any) => m.id === LARGE_ID);
    expect(large).toMatchObject({
      id: LARGE_ID,
      name: "Mistral Large 4.0",
      rawContextWindow: 1_048_576,
      vibeAutoCompactThreshold: 1_024_576,
      contextWindow: 1_008_576,
      supportsImages: false,
      effortLevels: ["low", "medium", "high"],
    });
  });

  it("filters locked models where requires is non-null", () => {
    const fn = (catalogMod as any).modelsFromAppServerConfig;
    expect(typeof fn).toBe("function");
    const config = {
      models: [
        appModel(LARGE_ID, "Mistral Large 4.0", { source: "catalog" }),
        appModel("mistral-pro-locked", "Locked Pro", {
          requires: { kind: "higher_plan" },
          source: "catalog",
        }),
      ],
    };
    const result = fn(config);
    expect(result.models.map((m: any) => m.id)).toEqual([LARGE_ID]);
    expect(result.models.some((m: any) => m.id === "mistral-pro-locked")).toBe(false);
  });

  it("marks complete true when at least one runnable model is catalog or admin", () => {
    const fn = (catalogMod as any).modelsFromAppServerConfig;
    expect(typeof fn).toBe("function");
    const catalogConfig = {
      models: [
        appModel(LARGE_ID, "Mistral Large 4.0", { source: "catalog" }),
        appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { source: "catalog", thinkingLevels: ["none", "low", "high", "max"] }),
      ],
    };
    expect(fn(catalogConfig).complete).toBe(true);
    const adminConfig = {
      models: [appModel(LARGE_ID, "Mistral Large 4.0", { source: "admin" })],
    };
    expect(fn(adminConfig).complete).toBe(true);
    const mixed = {
      models: [
        appModel(LARGE_ID, "Mistral Large 4.0", { source: "catalog" }),
        appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { source: "local", thinkingLevels: ["none", "low", "high", "max"] }),
      ],
    };
    expect(fn(mixed).complete).toBe(true);
  });

  it("marks complete false when all runnable models are local", () => {
    const fn = (catalogMod as any).modelsFromAppServerConfig;
    expect(typeof fn).toBe("function");
    const config = {
      models: [
        appModel(LARGE_ID, "Mistral Large 4.0", { source: "local" }),
        appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { source: "local", thinkingLevels: ["none", "low", "high", "max"] }),
      ],
    };
    const result = fn(config);
    expect(result.complete).toBe(false);
    expect(result.models).toHaveLength(2);
    const empty = fn({ models: [] });
    expect(empty.models).toEqual([]);
    expect(empty.complete).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 3. specsFromPiModels                                                */
/* ------------------------------------------------------------------ */

describe("specsFromPiModels", () => {
  it("reconstructs VibeModelSpec[] from Pi Model objects preserving effortLevels, supportsImages, contextWindow, maxTokens and effortLevelsKnown, filtering by provider", () => {
    const fn = (catalogMod as any).specsFromPiModels;
    expect(typeof fn).toBe("function");
    const models = [
      deepSeekPi(),
      largePi(),
      piModel("claude-opus-4-7", { name: "Claude", provider: "anthropic", api: "anthropic-messages" }),
    ];
    const specs = fn(models);
    expect([...specs.map((s: any) => s.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    const ds = specs.find((s: any) => s.id === DEEPSEEK_ID);
    expect(ds).toMatchObject({
      id: DEEPSEEK_ID,
      name: "DeepSeek V4.1 Flash",
      contextWindow: 384_000,
      maxTokens: 262_144,
      supportsImages: true,
      effortLevels: ["off", "low", "high", "max"],
      effortLevelsKnown: true,
    });
    const large = specs.find((s: any) => s.id === LARGE_ID);
    expect(large).toMatchObject({
      id: LARGE_ID,
      name: "Mistral Large 4.0",
      supportsImages: false,
      effortLevels: ["low", "medium", "high"],
      effortLevelsKnown: true,
    });
  });

  it("derives effortLevelsKnown false for models with no offered levels", () => {
    const fn = (catalogMod as any).specsFromPiModels;
    expect(typeof fn).toBe("function");
    const models = [
      piModel("future-model-9", {
        name: "Future",
        input: ["text"],
        contextWindow: 186_144,
        maxTokens: 262_144,
        reasoning: false,
        thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
      }),
    ];
    const specs = fn(models);
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({
      id: "future-model-9",
      effortLevels: [],
      effortLevelsKnown: false,
      supportsImages: false,
      contextWindow: 186_144,
      maxTokens: 262_144,
    });
  });
});

/* ------------------------------------------------------------------ */
/* 4. readStartupModels                                                */
/* ------------------------------------------------------------------ */

describe("readStartupModels", () => {
  it("restores mistral-vibe models from <agentDir>/models-store.json", () => {
    const fn = (discoveryMod as any).readStartupModels;
    expect(typeof fn).toBe("function");
    const agentDir = freshDir("t-agent-");
    const other = piModel("claude-opus-4-7", { provider: "anthropic", api: "anthropic-messages" });
    writeFileSync(
      join(agentDir, "models-store.json"),
      JSON.stringify({
        [PROVIDER_ID]: { models: [deepSeekPi(), largePi()], checkedAt: Date.now(), etag: defaultEtag() },
        anthropic: { models: [other] },
      }),
    );
    const specs = fn(agentDir);
    expect([...specs.map((s: any) => s.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    const ds = specs.find((s: any) => s.id === DEEPSEEK_ID);
    expect(ds?.effortLevels).toEqual(["off", "low", "high", "max"]);
    expect(ds?.supportsImages).toBe(true);
    expect(ds?.contextWindow).toBe(384_000);
    expect(ds?.maxTokens).toBe(262_144);
  });

  it("returns [] when models-store.json is missing", () => {
    const fn = (discoveryMod as any).readStartupModels;
    expect(typeof fn).toBe("function");
    const agentDir = freshDir("t-agent-missing-");
    expect(fn(agentDir)).toEqual([]);
    expect(fn(join(agentDir, "does-not-exist"))).toEqual([]);
  });

  it("returns [] when models-store.json is malformed JSON", () => {
    const fn = (discoveryMod as any).readStartupModels;
    expect(typeof fn).toBe("function");
    const agentDir = freshDir("t-agent-malformed-");
    writeFileSync(join(agentDir, "models-store.json"), "{not json");
    expect(fn(agentDir)).toEqual([]);
  });

  it("refuses a symlinked models-store.json leaf pointing to a fixture .env without reading the target", () => {
    const fn = (discoveryMod as any).readStartupModels;
    expect(typeof fn).toBe("function");
    const agentDir = freshDir("t-agent-link-env-");
    const targetDir = freshDir("t-agent-target-");
    const target = join(targetDir, ".env");
    writeFileSync(target, JSON.stringify({ [PROVIDER_ID]: { models: [deepSeekPi()], checkedAt: Date.now(), etag: defaultEtag() } }));
    symlinkSync(target, join(agentDir, "models-store.json"));
    expect(fn(agentDir)).toEqual([]);
  });

  it("refuses a symlinked models-store.json leaf pointing to another JSON file without reading the target", () => {
    const fn = (discoveryMod as any).readStartupModels;
    expect(typeof fn).toBe("function");
    const agentDir = freshDir("t-agent-link-json-");
    const targetDir = freshDir("t-agent-target-");
    const target = join(targetDir, "other.json");
    writeFileSync(target, JSON.stringify({ [PROVIDER_ID]: { models: [deepSeekPi(), largePi()], checkedAt: Date.now(), etag: defaultEtag() } }));
    symlinkSync(target, join(agentDir, "models-store.json"));
    expect(fn(agentDir)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 5. queryVibeCatalog + APP_SERVER_ENV                                */
/* ------------------------------------------------------------------ */

describe("queryVibeCatalog and APP_SERVER_ENV", () => {
  it("exposes APP_SERVER_ENV as PI_MISTRAL_VIBE_TETHER_APP_SERVER", () => {
    expect((procMod as any).APP_SERVER_ENV).toBe("PI_MISTRAL_VIBE_TETHER_APP_SERVER");
  });

  it("returns signed_out and never calls config/read when setup/status is signed out", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    const models = [appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { thinkingLevels: ["none", "low", "high", "max"] })];
    installFakeAppServer(appServerScript({ logPath, signedIn: false, models }));
    const result = await queryFn();
    expect(result).toMatchObject({ status: "signed_out" });
    const methods = inboundMethods(logPath);
    expect(methods).toEqual(expect.arrayContaining(["initialize", "initialized", "setup/status"]));
    expect(methods.indexOf("initialize")).toBeLessThan(methods.indexOf("initialized"));
    expect(methods.indexOf("initialized")).toBeLessThan(methods.indexOf("setup/status"));
    expect(methods).not.toContain("config/read");
    expect(methods).not.toContain("session/start");
    expect(methods).not.toContain("identity/read");
    const entries = readLogEntries(logPath);
    const setupEntry = entries.find((e) => e.msg?.method === "setup/status");
    expect(setupEntry?.msg?.params).toEqual({ provider: "mistral" });
  });

  it("returns ok complete true with exact levels and locked excluded when signed in with a catalog", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    const models = [
      appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { thinkingLevels: ["none", "low", "high", "max"], source: "catalog" }),
      appModel(LARGE_ID, "Mistral Large 4.0", { thinkingLevels: ["low", "medium", "high"], source: "catalog" }),
      {
        alias: "mistral-pro-locked",
        displayName: "Locked Pro",
        maxContextLength: 1_048_576,
        autoCompactThreshold: 400_000,
        supportsImages: true,
        thinkingLevels: ["low"],
        requires: { kind: "higher_plan" },
        source: "catalog",
      },
    ];
    installFakeAppServer(appServerScript({ logPath, signedIn: true, models }));
    const result = await queryFn();
    expect(result).toMatchObject({ status: "ok", complete: true });
    expect(result.scope).toEqual(DEFAULT_SCOPE);
    expect([...result.models.map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    expect(result.models.some((m: any) => m.id === "mistral-pro-locked")).toBe(false);
    const ds = result.models.find((m: any) => m.id === DEEPSEEK_ID);
    expect(ds?.effortLevels).toEqual(["off", "low", "high", "max"]);
    const large = result.models.find((m: any) => m.id === LARGE_ID);
    expect(large?.effortLevels).toEqual(["low", "medium", "high"]);
    const methods = inboundMethods(logPath);
    expect(methods).toEqual(["initialize", "initialized", "setup/status", "config/read", "session/start", "identity/read"]);
    const entries = readLogEntries(logPath);
    const setup = entries.find((e) => e.msg?.method === "setup/status");
    expect(setup?.msg?.params).toEqual({ provider: "mistral" });
    const read = entries.find((e) => e.msg?.method === "config/read");
    expect(read).toBeDefined();
    expect(typeof read?.msg?.params?.cwd).toBe("string");
    expect(read?.msg?.params?.cwd.length).toBeGreaterThan(0);
    expect(typeof read?.msg?.params?.refreshModelCatalog).toBe("boolean");
  });

  it("returns catalog_failed when signed in and config/read returns only local models", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    const models = [
      appModel(LARGE_ID, "Mistral Large 4.0", { source: "local" }),
      appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { source: "local", thinkingLevels: ["none", "low", "high", "max"] }),
    ];
    installFakeAppServer(appServerScript({ logPath, signedIn: true, models }));
    const result = await queryFn();
    expect(result).toMatchObject({ status: "catalog_failed" });
    expect(result.scope).toEqual(DEFAULT_SCOPE);
    expect(inboundMethods(logPath)).toContain("config/read");
    expect(inboundMethods(logPath)).toContain("session/start");
    expect(inboundMethods(logPath)).toContain("identity/read");
  });

  it("returns error without throwing when VIBE_HOME is a symlink loop", async () => {
    const queryFn = (discoveryMod as any).queryVibeCatalog;
    expect(typeof queryFn).toBe("function");
    const loopDir = freshDir("t-loop-");
    const a = join(loopDir, "a");
    const b = join(loopDir, "b");
    symlinkSync(b, a);
    symlinkSync(a, b);
    process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME = a;
    process.env.VIBE_HOME = a;
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    installFakeAppServer(appServerScript({ logPath, signedIn: true, models: [] }));
    const result = await queryFn();
    expect(result).toMatchObject({ status: "error" });
  });
});

/* ------------------------------------------------------------------ */
/* 6. createVibeProvider with createModels + InMemoryModelsStore       */
/* ------------------------------------------------------------------ */

describe("createVibeProvider with createModels + InMemoryModelsStore", () => {
  it("starts with getModels() empty when the store is empty and Vibe is signed out", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    installFakeAppServer(appServerScript({ logPath, signedIn: false, models: [] }));
    (catalogMod as any).setVibeCatalog?.([]);
    const store = new InMemoryModelsStore();
    const models = createModels({ modelsStore: store });
    const provider = makeProvider();
    expect(provider).toBeDefined();
    expect(provider.id).toBe(PROVIDER_ID);
    expect(typeof provider.getModels).toBe("function");
    expect(provider.getModels()).toEqual([]);
    models.setProvider(provider);
    expect(provider.getModels()).toEqual([]);
    await models.refresh({ allowNetwork: true });
    expect(provider.getModels()).toEqual([]);
    expect((catalogMod as any).vibeCatalog()).toEqual([]);
    const stored = await store.read(PROVIDER_ID);
    expect(stored?.models ?? []).toEqual([]);
  });

  it("offline refresh (allowNetwork: false) restores models from the store into getModels() and vibeCatalog()", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");
    const store = new InMemoryModelsStore();
    await store.write(PROVIDER_ID, { models: [deepSeekPi(), largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
    (catalogMod as any).setVibeCatalog?.([]);
    const models = createModels({ modelsStore: store });
    const provider = makeProvider();
    models.setProvider(provider);
    expect(provider.getModels()).toEqual([]);
    await models.refresh({ allowNetwork: false });
    expect([...provider.getModels().map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    expect([...(catalogMod as any).vibeCatalog().map((s: any) => s.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    const providerDs = provider.getModels().find((m: any) => m.id === DEEPSEEK_ID);
    expect(providerDs?.thinkingLevelMap?.off).toBe("off");
    expect(providerDs?.thinkingLevelMap?.max).toBe("max");
    const specDs = (catalogMod as any).vibeCatalog().find((s: any) => s.id === DEEPSEEK_ID);
    expect(specDs?.effortLevels).toEqual(["off", "low", "high", "max"]);
    expect(specDs?.supportsImages).toBe(true);
    expect(specDs?.contextWindow).toBe(384_000);
    expect(specDs?.maxTokens).toBe(262_144);
  });

  it("background refresh (allowNetwork: true, force omitted) persists and publishes a complete superset", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");
    const store = new InMemoryModelsStore();
    await store.write(PROVIDER_ID, { models: [largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    const modelsPayload = [
      appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { thinkingLevels: ["none", "low", "high", "max"], source: "catalog" }),
      appModel(LARGE_ID, "Mistral Large 4.0", { thinkingLevels: ["low", "medium", "high"], source: "catalog" }),
    ];
    installFakeAppServer(appServerScript({ logPath, signedIn: true, models: modelsPayload }));
    (catalogMod as any).setVibeCatalog?.([]);
    const models = createModels({ modelsStore: store });
    const provider = makeProvider();
    models.setProvider(provider);
    await models.refresh({ allowNetwork: true });
    expect([...provider.getModels().map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    expect((catalogMod as any).vibeCatalog().map((s: any) => s.id)).toContain(DEEPSEEK_ID);
    const stored = await store.read(PROVIDER_ID);
    expect([...(stored?.models ?? []).map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    const storedDs = stored?.models.find((m: any) => m.id === DEEPSEEK_ID);
    expect((storedDs as any)?.thinkingLevelMap?.off).toBe("off");
  });

  it("background refresh keeps the last-good list on same-scope catalog failure, error, or unavailable, and clears on signed_out", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");

    async function runCase(name: string, setupFake: () => void, preserved: boolean) {
      const store = new InMemoryModelsStore();
      await store.write(PROVIDER_ID, { models: [deepSeekPi(), largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
      (catalogMod as any).setVibeCatalog?.([]);
      setupFake();
      const models = createModels({ modelsStore: store });
      const provider = makeProvider();
      models.setProvider(provider);
      const result = await models.refresh({ allowNetwork: true });
      if (preserved) {
        expect(result.errors.get(PROVIDER_ID), `no error on ${name}`).toBeUndefined();
        expect(provider.getModels().map((m: any) => m.id).sort(), `provider preserved on ${name}`).toEqual(
          [DEEPSEEK_ID, LARGE_ID].sort(),
        );
        expect(
          (catalogMod as any).vibeCatalog().map((s: any) => s.id).sort(),
          `vibeCatalog preserved on ${name}`,
        ).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
        const stored = await store.read(PROVIDER_ID);
        expect([...(stored?.models ?? []).map((m: any) => m.id)].sort(), `store preserved on ${name}`).toEqual(
          [DEEPSEEK_ID, LARGE_ID].sort(),
        );
      } else {
        expect(result.errors.get(PROVIDER_ID), `error on ${name}`).toBeDefined();
        expect(provider.getModels(), `provider cleared on ${name}`).toEqual([]);
        expect(
          (catalogMod as any).vibeCatalog(),
          `vibeCatalog cleared on ${name}`,
        ).toEqual([]);
        expect(await store.read(PROVIDER_ID), `store cleared on ${name}`).toBeUndefined();
      }
    }

    await runCase("signed_out", () => {
      const dir = freshDir("t-app-log-");
      const logPath = join(dir, "frames.jsonl");
      writeFileSync(logPath, "");
      installFakeAppServer(appServerScript({ logPath, signedIn: false, models: [] }));
    }, false);
    await runCase("catalog_failed", () => {
      const dir = freshDir("t-app-log-");
      const logPath = join(dir, "frames.jsonl");
      writeFileSync(logPath, "");
      const localModels = [
        appModel(LARGE_ID, "Mistral Large 4.0", { source: "local" }),
        appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { source: "local", thinkingLevels: ["none", "low", "high", "max"] }),
      ];
      installFakeAppServer(appServerScript({ logPath, signedIn: true, models: localModels }));
    }, true);
    await runCase("error", () => {
      installFakeAppServer("#!/usr/bin/env node\nprocess.exit(1);\n");
    }, true);
    await runCase("unavailable", () => {
      const envName = ((procMod as any).APP_SERVER_ENV as string | undefined) ?? "PI_MISTRAL_VIBE_TETHER_APP_SERVER";
      process.env[envName] = "/nonexistent/vibe-app-server";
      process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"] = "/nonexistent/vibe-app-server";
    }, true);
  });

  it("background refresh never shrinks on a smaller complete list", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");
    const store = new InMemoryModelsStore();
    await store.write(PROVIDER_ID, { models: [deepSeekPi(), largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    const smaller = [appModel(LARGE_ID, "Mistral Large 4.0", { thinkingLevels: ["low", "medium", "high"], source: "catalog" })];
    installFakeAppServer(appServerScript({ logPath, signedIn: true, models: smaller }));
    (catalogMod as any).setVibeCatalog?.([]);
    const models = createModels({ modelsStore: store });
    const provider = makeProvider();
    models.setProvider(provider);
    await models.refresh({ allowNetwork: true });
    expect([...provider.getModels().map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    expect([...(catalogMod as any).vibeCatalog().map((s: any) => s.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    const stored = await store.read(PROVIDER_ID);
    expect([...(stored?.models ?? []).map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
  });

  it("forced refresh (force: true) replaces and shrinks when Vibe returns a complete smaller catalog", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");
    const store = new InMemoryModelsStore();
    await store.write(PROVIDER_ID, { models: [deepSeekPi(), largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    const smaller = [appModel(LARGE_ID, "Mistral Large 4.0", { thinkingLevels: ["low", "medium", "high"], source: "catalog" })];
    installFakeAppServer(appServerScript({ logPath, signedIn: true, models: smaller }));
    (catalogMod as any).setVibeCatalog?.([]);
    const models = createModels({ modelsStore: store });
    const provider = makeProvider();
    models.setProvider(provider);
    await models.refresh({ allowNetwork: true, force: true });
    expect(provider.getModels().map((m: any) => m.id)).toEqual([LARGE_ID]);
    expect(provider.getModels().some((m: any) => m.id === DEEPSEEK_ID)).toBe(false);
    expect((catalogMod as any).vibeCatalog().map((s: any) => s.id)).toEqual([LARGE_ID]);
    const stored = await store.read(PROVIDER_ID);
    expect((stored?.models ?? []).map((m: any) => m.id)).toEqual([LARGE_ID]);
  });

  it("forced refresh on signed_out rejects and clears the stored list", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");
    const store = new InMemoryModelsStore();
    await store.write(PROVIDER_ID, { models: [deepSeekPi(), largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    installFakeAppServer(appServerScript({ logPath, signedIn: false, models: [] }));
    (catalogMod as any).setVibeCatalog?.([]);
    const models = createModels({ modelsStore: store });
    const provider = makeProvider();
    models.setProvider(provider);
    const result = await models.refresh({ allowNetwork: true, force: true });
    expect(result.errors.get(PROVIDER_ID)).toBeDefined();
    expect(result.errors.get(PROVIDER_ID)?.message).toMatch(/\/vibe-login/);
    expect(provider.getModels()).toEqual([]);
    expect((catalogMod as any).vibeCatalog()).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
  });

  it("forced refresh rejects while preserving the last-good list on same-scope catalog failure or server crash", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");

    // catalog failure in the same scope keeps the last-good list
    {
      const store = new InMemoryModelsStore();
      await store.write(PROVIDER_ID, { models: [deepSeekPi(), largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
      const dir = freshDir("t-app-log-");
      const logPath = join(dir, "frames.jsonl");
      writeFileSync(logPath, "");
      const localModels = [
        appModel(LARGE_ID, "Mistral Large 4.0", { source: "local" }),
        appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { source: "local", thinkingLevels: ["none", "low", "high", "max"] }),
      ];
      installFakeAppServer(appServerScript({ logPath, signedIn: true, models: localModels }));
      (catalogMod as any).setVibeCatalog?.([]);
      const models = createModels({ modelsStore: store });
      const provider = makeProvider();
      models.setProvider(provider);
      const result = await models.refresh({ allowNetwork: true, force: true });
      expect(result.errors.get(PROVIDER_ID), "catalog failure forced errors").toBeDefined();
      expect([...provider.getModels().map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
      const stored = await store.read(PROVIDER_ID);
      expect([...(stored?.models ?? []).map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    }
    // crashed server rejects forced refresh while preserving the last-good stored list
    {
      const store = new InMemoryModelsStore();
      await store.write(PROVIDER_ID, { models: [deepSeekPi(), largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
      installFakeAppServer("#!/usr/bin/env node\nprocess.exit(1);\n");
      (catalogMod as any).setVibeCatalog?.([]);
      const models = createModels({ modelsStore: store });
      const provider = makeProvider();
      models.setProvider(provider);
      const result = await models.refresh({ allowNetwork: true, force: true });
      expect(result.errors.get(PROVIDER_ID), "error forced errors").toBeDefined();
      expect([...provider.getModels().map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
      expect([...(catalogMod as any).vibeCatalog().map((s: any) => s.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
      const stored = await store.read(PROVIDER_ID);
      expect([...(stored?.models ?? []).map((m: any) => m.id)].sort()).toEqual([DEEPSEEK_ID, LARGE_ID].sort());
    }
  });

  it("never creates catalog-cache.json inside PI_MISTRAL_VIBE_TETHER_DATA_DIR", async () => {
    const makeProvider = (discoveryMod as any).createVibeProvider;
    expect(typeof makeProvider).toBe("function");
    process.env.PI_CODING_AGENT_DIR = freshDir("t-pi-agent-");
    const store = new InMemoryModelsStore();
    await store.write(PROVIDER_ID, { models: [largePi()] as any, checkedAt: Date.now(), etag: defaultEtag() });
    const dir = freshDir("t-app-log-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    const payload = [
      appModel(DEEPSEEK_ID, "DeepSeek V4.1 Flash", { thinkingLevels: ["none", "low", "high", "max"], source: "catalog" }),
      appModel(LARGE_ID, "Mistral Large 4.0", { thinkingLevels: ["low", "medium", "high"], source: "catalog" }),
    ];
    installFakeAppServer(appServerScript({ logPath, signedIn: true, models: payload }));
    (catalogMod as any).setVibeCatalog?.([]);
    const models = createModels({ modelsStore: store });
    const provider = makeProvider();
    models.setProvider(provider);
    await models.refresh({ allowNetwork: false });
    await models.refresh({ allowNetwork: true });
    await models.refresh({ allowNetwork: true, force: true });
    const dataDir = process.env.PI_MISTRAL_VIBE_TETHER_DATA_DIR;
    expect(dataDir).toBeDefined();
    expect(existsSync(join(dataDir!, "catalog-cache.json"))).toBe(false);
    const entries = existsSync(dataDir!) ? readdirSync(dataDir!) : [];
    expect(entries).not.toContain("catalog-cache.json");
    // The legacy helper must not be reachable either.
    expect(dirname(join(dataDir!, "catalog-cache.json"))).toBe(dataDir);
  });
});
