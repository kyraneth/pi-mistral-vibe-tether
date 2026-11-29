/**
 * Pre-run checks: a turn proves the signed-in scope before it sends.
 *
 * A saved model list is labelled with the scope that produced it. The
 * provider restores those rows at load without spawning anything, then
 * proves the live scope on the first turn and on every reuse of a parked
 * session. A changed account, a changed endpoint, a missing login, or an
 * unreadable identity refuses before any prompt is sent and asks Pi to
 * refresh the catalog.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as discoveryMod from "../src/model-discovery.js";
import extensionDefault from "../index.js";
import { activeCliProcessCount, retireAllCliProcesses } from "../src/cli-process.js";
import { setVibeCatalog } from "../src/catalog.js";
import { cleanupRuntimeDir, resetRuntimeDirForTests } from "../src/runtime-dir.js";
import { resetDisclosuresForTests, STRICT_ENV } from "../src/degradations.js";
import { resetStatusForTests } from "../src/cli-status.js";
import { resetLoginFaultForTests } from "../src/login.js";
import { stopHandoffBroker } from "../src/handoff-broker.js";

const PROVIDER_ID = "mistral-vibe";
const ONE = "a-only-one";
const TWO = "a-only-two";
const DEFAULT_ENDPOINT = "https://api.mistral.ai/v1";
const SHARED_ENDPOINT = "http://127.0.0.1:41234/shared/v1";
const OTHER_ENDPOINT = "http://127.0.0.1:41234/other/v1";

type Scope = {
  endpoint: string;
  accountId: string;
  workspaceId: string | null;
  organizationId: string | null;
};

const scopeA: Scope = {
  endpoint: DEFAULT_ENDPOINT,
  accountId: "acct-a",
  workspaceId: "ws-a",
  organizationId: "org-a",
};
const scopeB: Scope = {
  endpoint: DEFAULT_ENDPOINT,
  accountId: "acct-b",
  workspaceId: "ws-b",
  organizationId: "org-b",
};
const scopeSharedA: Scope = {
  endpoint: SHARED_ENDPOINT,
  accountId: "acct-a",
  workspaceId: "ws-a",
  organizationId: "org-a",
};

const MODEL: any = {
  id: ONE,
  provider: PROVIDER_ID,
  api: PROVIDER_ID,
  baseUrl: "pi-mistral-vibe-tether",
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: true,
  contextWindow: 384000,
  maxTokens: 262144,
  thinkingLevelMap: {
    off: "off",
    minimal: null,
    low: null,
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  },
};

const tempDirs: string[] = [];
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function freshPair(prefix = "t-vr-"): { dir: string; statePath: string; logPath: string } {
  const dir = freshDir(prefix);
  const statePath = join(dir, "state.json");
  const logPath = join(dir, "log.jsonl");
  return { dir, statePath, logPath };
}

function writeState(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

function piModelFor(id: string): Record<string, unknown> {
  const levels = id === TWO ? ["medium", "max"] : ["off", "high"];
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
    contextWindow: 384000,
    maxTokens: 262144,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function seedWarmStore(scope: Scope, ids: string[] = [ONE, TWO]): void {
  const agentDir = process.env["PI_CODING_AGENT_DIR"]!;
  mkdirSync(agentDir, { recursive: true });
  const models = ids.map((id) => piModelFor(id));
  const etag = (discoveryMod as any).serializeVibeScope(scope);
  writeFileSync(
    join(agentDir, "models-store.json"),
    JSON.stringify({ [PROVIDER_ID]: { models, checkedAt: Date.now(), etag } }),
  );
}

function identityFor(scope: Scope): Record<string, unknown> {
  return {
    id: scope.accountId,
    workspace: { id: scope.workspaceId, name: "Workspace " + String(scope.workspaceId) },
    organization: {
      id: scope.organizationId,
      name: "Organization " + String(scope.organizationId),
    },
  };
}

function writeHostLogin(): string {
  const home = process.env["PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME"]!;
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".env"), "test-login\n");
  return home;
}

function removeHostLogin(): void {
  const home = process.env["PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME"]!;
  try {
    rmSync(join(home, ".env"), { force: true });
  } catch {
    /* best-effort */
  }
}

function replaceHostLogin(): void {
  const home = process.env["PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME"]!;
  try {
    rmSync(join(home, ".env"), { force: true });
  } catch {
    /* best-effort */
  }
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".env"), "test-login-new\n");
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

function countSpawns(logPath: string): number {
  return readLogEntries(logPath).filter((e: any) => e.dir === "spawn").length;
}

function countInbound(logPath: string, method: string): number {
  return readLogEntries(logPath).filter(
    (e: any) => e.dir === "in" && e.msg?.method === method,
  ).length;
}

function inboundMethods(logPath: string): string[] {
  return readLogEntries(logPath)
    .filter((e: any) => e.dir === "in")
    .map((e: any) => e.msg?.method)
    .filter((m: any) => typeof m === "string");
}

function inboundParams(logPath: string, method: string): any {
  return readLogEntries(logPath).find(
    (e: any) => e.dir === "in" && e.msg?.method === method,
  )?.msg?.params;
}

function lastIndexOfMethod(entries: any[], method: string): number {
  let idx = -1;
  entries.forEach((e: any, i: number) => {
    if (e.dir === "in" && e.msg?.method === method) idx = i;
  });
  return idx;
}

/* Fake ACP child with a mutable identity state file. */
function vibeAcpScript(statePath: string, logPath: string): string {
  const lines = [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const { createInterface } = require('node:readline');",
    "const logPath = " + JSON.stringify(logPath) + ";",
    "const statePath = " + JSON.stringify(statePath) + ";",
    "function log(entry){ try{ fs.appendFileSync(logPath, JSON.stringify(entry)+'\\n'); }catch{} }",
    "log({dir:'spawn', pid: process.pid});",
    "function readState(){ try{ return JSON.parse(fs.readFileSync(statePath,'utf8')); }catch{ return {identity:null, identityError:false}; } }",
    "function send(obj){ log({dir:'out', msg:obj}); try{ process.stdout.write(JSON.stringify(obj)+'\\n'); }catch{} }",
    "let sessionId = 'acp-session-1';",
    "let turn = 0;",
    "let configOptions = [",
    "  { id:'agent', currentValue:'default', options:[{value:'default'},{value:'pi'}] },",
    "  { id:'mode', currentValue:'auto', options:[{value:'ask'},{value:'auto'}] },",
    "  { id:'model', currentValue:'mistral-large-4-0', options:[{value:'mistral-large-4-0'},{value:'a-only-one'},{value:'a-only-two'}] },",
    "  { id:'thinking', currentValue:'low', options:[{value:'off'},{value:'low'},{value:'medium'},{value:'high'},{value:'max'}] },",
    "];",
    "let currentModeId = 'auto';",
    "const availableModes = [{id:'ask'},{id:'auto'}];",
    "function usageForTurn(){ if(turn===1) return {inputTokens:1000, outputTokens:100, cachedReadTokens:200}; if(turn===2) return {inputTokens:2600, outputTokens:260, cachedReadTokens:1200}; return {inputTokens:4000, outputTokens:400, cachedReadTokens:2000}; }",
    "function sendUpdate(update){ send({jsonrpc:'2.0', method:'session/update', params:{sessionId, update}}); }",
    "function handlePrompt(id, params){ turn += 1; const blocks = params.prompt || []; log({dir:'prompt', turn, blocks}); const usage = usageForTurn(); sendUpdate({sessionUpdate:'usage_update', used: usage.inputTokens + usage.outputTokens}); const reply = 'reply to: ' + JSON.stringify(blocks).slice(0,400); sendUpdate({sessionUpdate:'agent_message_chunk', content:{type:'text', text: reply}}); send({jsonrpc:'2.0', id, result:{stopReason:'end_turn', usage}}); }",
    "const rl = createInterface({input: process.stdin});",
    "rl.on('line', (line)=>{",
    "  let msg; try{ msg = JSON.parse(line); }catch{ return; }",
    "  log({dir:'in', msg});",
    "  if(msg.method===undefined){ return; }",
    "  if(msg.id===undefined||msg.id===null){ return; }",
    "  const id = msg.id;",
    "  const params = msg.params || {};",
    "  if(msg.method==='initialize'){",
    "    send({jsonrpc:'2.0', id, result:{agentInfo:{version:'3.1.5', name:'vibe'}, agentCapabilities:{promptCapabilities:{image:true}}}});",
    "  } else if(msg.method==='session/new'){",
    "    send({jsonrpc:'2.0', id, result:{sessionId, configOptions, modes:{availableModes, currentModeId}}});",
    "  } else if(msg.method==='session/set_mode'){",
    "    currentModeId = params.modeId;",
    "    const mo = configOptions.find((o)=>o.id==='mode');",
    "    if(mo) mo.currentValue = params.modeId;",
    "    send({jsonrpc:'2.0', id, result:{}});",
    "  } else if(msg.method==='session/set_config_option'){",
    "    const opt = configOptions.find((o)=>o.id===params.configId);",
    "    if(opt) opt.currentValue = params.value;",
    "    log({dir:'set_config_option', configId: params.configId, value: params.value});",
    "    send({jsonrpc:'2.0', id, result:{configOptions}});",
    "  } else if(msg.method==='session/prompt'){",
    "    handlePrompt(id, params);",
    "  } else if(msg.method==='_identity/read'){",
    "    const st = readState();",
    "    if(st.identityError){ send({jsonrpc:'2.0', id, error:{code:-32000, message:'identity unavailable'}}); }",
    "    else if(st.identity===null || st.identity===undefined){ send({jsonrpc:'2.0', id, result:{}}); }",
    "    else { send({jsonrpc:'2.0', id, result: st.identity}); }",
    "  } else if(msg.method==='_account/read'){",
    "    send({jsonrpc:'2.0', id, result:{plan:{name:'Test'}, budget:{usagePercentage:1, resetAt:'2026-12-01T00:00:00Z', paygEnabled:false}, keyScope:'vibe:read', accessScope:'full'}});",
    "  } else if(msg.method==='fixture/fence'){",
    "    send({jsonrpc:'2.0', id, result:{}});",
    "  } else {",
    "    send({jsonrpc:'2.0', id, error:{code:-32601, message:'unsupported '+msg.method}});",
    "  }",
    "});",
    "process.on('SIGTERM', ()=>process.exit(0));",
  ];
  return lines.join("\n") + "\n";
}

function installFakeVibeAcp(statePath: string, logPath: string): { bin: string; dir: string } {
  const dir = freshDir("t-vr-");
  const bin = join(dir, "vibe-acp");
  writeFileSync(bin, vibeAcpScript(statePath, logPath));
  chmodSync(bin, 0o755);
  process.env["PI_MISTRAL_VIBE_TETHER_CLI"] = bin;
  return { bin, dir };
}

/* Fake app server with a mutable state file. */
function appServerScript(statePath: string, logPath: string): string {
  const lines = [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const { createInterface } = require('node:readline');",
    "const logPath = " + JSON.stringify(logPath) + ";",
    "const statePath = " + JSON.stringify(statePath) + ";",
    "function log(entry){ try{ fs.appendFileSync(logPath, JSON.stringify(entry)+'\\n'); }catch{} }",
    "log({dir:'spawn', pid: process.pid});",
    "function readState(){ try{ return JSON.parse(fs.readFileSync(statePath,'utf8')); }catch{ return {signedIn:false, apiBase:'https://api.mistral.ai/v1', identity:null, identityError:false, models:[]}; } }",
    "function send(obj){ log({dir:'out', msg:obj}); try{ process.stdout.write(JSON.stringify(obj)+'\\n'); }catch{} }",
    "const rl = createInterface({input: process.stdin});",
    "rl.on('line', (line)=>{",
    "  let msg; try{ msg = JSON.parse(line); }catch{ return; }",
    "  log({dir:'in', msg});",
    "  if(msg.method===undefined){ return; }",
    "  if(msg.id===undefined||msg.id===null){ return; }",
    "  const id = msg.id;",
    "  const st = readState();",
    "  const apiBase = st.apiBase || 'https://api.mistral.ai/v1';",
    "  if(msg.method==='initialize'){",
    "    send({jsonrpc:'2.0', id, result:{protocolVersion:1, capabilities:{}, serverInfo:{name:'vibe-app-server', version:'3.1.5'}}});",
    "  } else if(msg.method==='setup/status'){",
    "    if(st.signedIn){ send({jsonrpc:'2.0', id, result:{provider:{name:'mistral', apiBase}, mistralProvider:{apiBase}, hasApiKey:true, activeCredentialSource:'env', mistralActiveCredentialSource:'env'}}); }",
    "    else { send({jsonrpc:'2.0', id, result:{provider:{name:'mistral', apiBase}, mistralProvider:{apiBase}, hasApiKey:false, activeCredentialSource:null, mistralActiveCredentialSource:null}}); }",
    "  } else if(msg.method==='session/start'){",
    "    send({jsonrpc:'2.0', id, result:{state:{session:{id:'sess-1'}}, session:{id:'sess-1'}}});",
    "  } else if(msg.method==='identity/read'){",
    "    if(st.identityError){ send({jsonrpc:'2.0', id, error:{code:-32000, message:'identity unavailable'}}); }",
    "    else { send({jsonrpc:'2.0', id, result:{identity: st.identity ?? null}}); }",
    "  } else if(msg.method==='config/read'){",
    "    send({jsonrpc:'2.0', id, result:{config:{models: st.models || []}}});",
    "  } else {",
    "    send({jsonrpc:'2.0', id, error:{code:-32601, message:'unsupported '+msg.method}});",
    "  }",
    "});",
    "process.on('SIGTERM', ()=>process.exit(0));",
  ];
  return lines.join("\n") + "\n";
}

function installFakeAppServer(statePath: string, logPath: string): { bin: string; dir: string } {
  const dir = freshDir("t-vr-");
  const bin = join(dir, "vibe-app-server");
  writeFileSync(bin, appServerScript(statePath, logPath));
  chmodSync(bin, 0o755);
  process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"] = bin;
  return { bin, dir };
}

function spawnLoggerScript(logPath: string): string {
  return [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "try{ fs.appendFileSync(" + JSON.stringify(logPath) + ", JSON.stringify({dir:'spawn', pid: process.pid})+'\\n'); }catch{}",
    "process.on('SIGTERM', ()=>process.exit(0));",
    "process.stdin.resume();",
    "setInterval(()=>{},1000);",
    "",
  ].join("\n");
}

function installSpawnLogger(kind: string, logPath: string): string {
  const dir = freshDir("t-vr-");
  const bin = join(dir, kind);
  writeFileSync(bin, spawnLoggerScript(logPath));
  chmodSync(bin, 0o755);
  return bin;
}

function fakePi(): {
  pi: any;
  providers: any[];
  commands: any[];
  handlers: Map<string, any[]>;
  appended: Array<{ entryType: string; data: any }>;
} {
  const handlers = new Map<string, any[]>();
  const providers: any[] = [];
  const commands: any[] = [];
  const appended: Array<{ entryType: string; data: any }> = [];
  const pi: any = {
    on: (event: string, handler: any) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(handler);
    },
    registerProvider: (...args: any[]) => {
      const a = args[0];
      if (typeof a === "object") providers.push({ id: a.id, config: a });
      else providers.push({ id: a, config: args[1] });
    },
    registerCommand: (name: string, def: any) => commands.push({ name, def }),
    registerEntryRenderer: () => {},
    appendEntry: (entryType: string, data: any) => appended.push({ entryType, data }),
  };
  return { pi, providers, commands, handlers, appended };
}

async function loadExtension(
  sessionId: string,
  refreshMock: any,
): Promise<{ fake: ReturnType<typeof fakePi>; provider: any }> {
  const fake = fakePi();
  await (extensionDefault as any)(fake.pi);
  expect(fake.providers.length).toBeGreaterThan(0);
  const provider = (fake.providers[0] as any).config;
  expect(provider).toBeDefined();
  const ctx: any = {
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
    model: { provider: PROVIDER_ID },
    modelRegistry: { refresh: refreshMock },
  };
  const handlers = fake.handlers.get("session_start") ?? [];
  for (const handler of handlers) {
    await handler({ type: "session_start", model: { provider: PROVIDER_ID } }, ctx);
  }
  return { fake, provider };
}

async function runExtensionTurn(provider: any, sessionId: string, messages: any[]): Promise<any> {
  const streamFn = (provider.streamSimple ?? provider.stream) as any;
  expect(typeof streamFn).toBe("function");
  const context = { systemPrompt: "sys", messages, tools: [] as any[] };
  const stream: any = streamFn(MODEL, context, { sessionId });
  expect(stream).toBeDefined();
  return await stream.result();
}

function expectRefreshWithNetwork(refreshMock: any): void {
  expect(refreshMock).toHaveBeenCalled();
  const arg = (refreshMock as any).mock.calls[0]?.[0] as any;
  expect(arg).toMatchObject({ providers: [PROVIDER_ID], allowNetwork: true });
}

function errorText(result: any): string {
  return String(result?.errorMessage ?? "");
}

function expectRefusalWithCommands(result: any): void {
  expect(result.stopReason).toBe("error");
  const msg = errorText(result);
  expect(msg).toContain("/vibe-login");
  expect(msg).toContain("/vibe-status refresh");
}

afterEach(async () => {
  delete process.env["PI_MISTRAL_VIBE_TETHER_CLI"];
  delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
  delete process.env[STRICT_ENV];
  delete process.env["VIBE_HOME"];
  try {
    (discoveryMod as any).setActiveCatalogScope?.(undefined);
  } catch {
    /* best-effort */
  }
  try {
    await retireAllCliProcesses("test-cleanup");
  } catch {
    /* best-effort */
  }
  try {
    await stopHandoffBroker();
  } catch {
    /* best-effort */
  }
  try {
    cleanupRuntimeDir();
  } catch {
    /* best-effort */
  }
  try {
    resetRuntimeDirForTests();
  } catch {
    /* best-effort */
  }
  try {
    resetDisclosuresForTests();
  } catch {
    /* best-effort */
  }
  try {
    resetStatusForTests();
  } catch {
    /* best-effort */
  }
  try {
    resetLoginFaultForTests();
  } catch {
    /* best-effort */
  }
  try {
    setVibeCatalog([]);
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

describe("scope helpers", () => {
  it("exposes the default endpoint constant", () => {
    expect((discoveryMod as any).DEFAULT_MISTRAL_API_BASE).toBe(
      "https://api.mistral.ai/v1",
    );
  }, 30000);

  it("stores and clears the active scope", () => {
    const getFn = (discoveryMod as any).getActiveCatalogScope;
    const setFn = (discoveryMod as any).setActiveCatalogScope;
    expect(typeof getFn).toBe("function");
    expect(typeof setFn).toBe("function");
    setFn(scopeA);
    expect(getFn()).toEqual(scopeA);
    setFn(scopeB);
    expect(getFn()).toEqual(scopeB);
    setFn(undefined);
    expect(getFn()).toBeUndefined();
  }, 30000);

  it("extracts scope from a direct identity payload", () => {
    const fn = (discoveryMod as any).scopeFromIdentityPayload;
    expect(typeof fn).toBe("function");
    const direct = {
      id: "acct-a",
      workspace: { id: "ws-a" },
      organization: { id: "org-a" },
    };
    expect(fn(direct, DEFAULT_ENDPOINT)).toEqual(scopeA);
  }, 30000);

  it("extracts scope from a wrapped identity payload", () => {
    const fn = (discoveryMod as any).scopeFromIdentityPayload;
    expect(typeof fn).toBe("function");
    const wrapped = {
      identity: {
        id: "acct-a",
        workspace: { id: "ws-a" },
        organization: { id: "org-a" },
      },
    };
    expect(fn(wrapped, DEFAULT_ENDPOINT)).toEqual(scopeA);
  }, 30000);

  it("returns undefined when id or endpoint is missing", () => {
    const fn = (discoveryMod as any).scopeFromIdentityPayload;
    expect(typeof fn).toBe("function");
    const direct = {
      id: "acct-a",
      workspace: { id: "ws-a" },
      organization: { id: "org-a" },
    };
    expect(fn(null, DEFAULT_ENDPOINT)).toBeUndefined();
    expect(fn(undefined, DEFAULT_ENDPOINT)).toBeUndefined();
    expect(fn({ workspace: { id: "ws-a" } }, DEFAULT_ENDPOINT)).toBeUndefined();
    expect(
      fn({ id: "", workspace: { id: "ws-a" }, organization: { id: "org-a" } }, DEFAULT_ENDPOINT),
    ).toBeUndefined();
    expect(fn(direct, "")).toBeUndefined();
    expect(fn(direct, undefined)).toBeUndefined();
    expect(fn(direct, null)).toBeUndefined();
  }, 30000);

  it("attests a matching scope through the app server", async () => {
    const fn = (discoveryMod as any).attestVibeScope;
    expect(typeof fn).toBe("function");
    writeHostLogin();
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeA),
      identityError: false,
      models: [],
    });
    installFakeAppServer(pair.statePath, pair.logPath);
    const result: any = await fn({});
    expect(result.status).toBe("ok");
    expect(result.scope).toEqual(scopeA);
    const methods = inboundMethods(pair.logPath);
    expect(methods).toEqual(
      expect.arrayContaining(["initialize", "initialized", "setup/status", "session/start", "identity/read"]),
    );
    expect(inboundParams(pair.logPath, "session/start")?.kind).toBe("ephemeral");
  }, 30000);

  it("reports signed out from the app server", async () => {
    const fn = (discoveryMod as any).attestVibeScope;
    expect(typeof fn).toBe("function");
    writeHostLogin();
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, {
      signedIn: false,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeA),
      identityError: false,
      models: [],
    });
    installFakeAppServer(pair.statePath, pair.logPath);
    const result: any = await fn({});
    expect(result.status).toBe("signed_out");
    const methods = inboundMethods(pair.logPath);
    expect(methods).toContain("setup/status");
    expect(methods).not.toContain("session/start");
  }, 30000);

  it("reports unverified when identity is null", async () => {
    const fn = (discoveryMod as any).attestVibeScope;
    expect(typeof fn).toBe("function");
    writeHostLogin();
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: null,
      identityError: false,
      models: [],
    });
    installFakeAppServer(pair.statePath, pair.logPath);
    const result: any = await fn({});
    expect(result.status).toBe("unverified");
    expect(typeof result.reason).toBe("string");
    expect(String(result.reason).length).toBeGreaterThan(0);
  }, 30000);

  it("reports unverified when identity read fails", async () => {
    const fn = (discoveryMod as any).attestVibeScope;
    expect(typeof fn).toBe("function");
    writeHostLogin();
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeA),
      identityError: true,
      models: [],
    });
    installFakeAppServer(pair.statePath, pair.logPath);
    const result: any = await fn({});
    expect(result.status).toBe("unverified");
    expect(typeof result.reason).toBe("string");
    expect(String(result.reason).length).toBeGreaterThan(0);
  }, 30000);

  it("reports unavailable when no app server is resolvable", async () => {
    const fn = (discoveryMod as any).attestVibeScope;
    expect(typeof fn).toBe("function");
    writeHostLogin();
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const result: any = await fn({});
    expect(result.status).toBe("unavailable");
    expect(typeof result.reason).toBe("string");
    expect(String(result.reason).length).toBeGreaterThan(0);
  }, 30000);

  it("reports error for an invalid app server override", async () => {
    const fn = (discoveryMod as any).attestVibeScope;
    expect(typeof fn).toBe("function");
    writeHostLogin();
    const missing = join(freshDir("t-vr-"), "missing-server");
    process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"] = missing;
    const result: any = await fn({});
    expect(result.status).toBe("error");
    expect(typeof result.reason).toBe("string");
    expect(String(result.reason).length).toBeGreaterThan(0);
  }, 30000);
});

describe("startup restores saved scope-labelled rows", () => {
  it("lists saved rows immediately with scope and spawns nothing", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    const cliPair = freshPair();
    const appPair = freshPair();
    writeFileSync(cliPair.logPath, "");
    writeFileSync(appPair.logPath, "");
    const cliBin = installSpawnLogger("vibe-acp", cliPair.logPath);
    const appBin = installSpawnLogger("vibe-app-server", appPair.logPath);
    process.env["PI_MISTRAL_VIBE_TETHER_CLI"] = cliBin;
    process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"] = appBin;
    const fake = fakePi();
    await (extensionDefault as any)(fake.pi);
    expect(fake.providers.length).toBeGreaterThan(0);
    const provider = (fake.providers[0] as any).config;
    const ids = (provider.getModels() as any[]).map((m: any) => m.id as string);
    expect(ids).toContain(ONE);
    expect(ids).toContain(TWO);
    const getFn = (discoveryMod as any).getActiveCatalogScope;
    expect(typeof getFn).toBe("function");
    expect(getFn()).toEqual(scopeA);
    await new Promise((r) => setTimeout(r, 50));
    expect(countSpawns(cliPair.logPath)).toBe(0);
    expect(countSpawns(appPair.logPath)).toBe(0);
  }, 30000);
});

describe("default endpoint first request via own child", () => {
  it("refuses an account switch without prompting", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeB), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s1-bswitch";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(result);
    expect(errorText(result)).toMatch(/account|signed out|changed/i);
    expect(countInbound(pair.logPath, "_identity/read")).toBeGreaterThanOrEqual(1);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("refuses a missing login without spawning", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    removeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s1-logout";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("error");
    expect(errorText(result)).toMatch(/signed out/i);
    expect(errorText(result)).toContain("/vibe-login");
    expect(errorText(result)).toContain("/vibe-status refresh");
    expect(countSpawns(pair.logPath)).toBe(0);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("refuses when identity is empty", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: null, identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s1-empty";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("error");
    expect(errorText(result)).toMatch(/verify|unverified/i);
    expect(errorText(result)).toContain("/vibe-login");
    expect(errorText(result)).toContain("/vibe-status refresh");
    expect(countInbound(pair.logPath, "_identity/read")).toBeGreaterThanOrEqual(1);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("refuses when identity read fails", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: true });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s1-rpce";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("error");
    expect(errorText(result)).toMatch(/verify|unverified/i);
    expect(errorText(result)).toContain("/vibe-login");
    expect(errorText(result)).toContain("/vibe-status refresh");
    expect(countInbound(pair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("allows a matching account on one child without refresh", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s1-ok";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("stop");
    expect(countSpawns(pair.logPath)).toBe(1);
    expect(countInbound(pair.logPath, "_identity/read")).toBeGreaterThanOrEqual(1);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(1);
    expect(refreshMock).not.toHaveBeenCalled();
  }, 30000);
});

describe("custom endpoint via app server", () => {
  it("refuses an account switch without opening the child", async () => {
    seedWarmStore(scopeSharedA, [ONE, TWO]);
    writeHostLogin();
    const acpPair = freshPair();
    const appPair = freshPair();
    writeFileSync(acpPair.logPath, "");
    writeFileSync(appPair.logPath, "");
    writeState(acpPair.statePath, { identity: identityFor(scopeA), identityError: false });
    writeState(appPair.statePath, {
      signedIn: true,
      apiBase: SHARED_ENDPOINT,
      identity: identityFor(scopeB),
      identityError: false,
      models: [],
    });
    installFakeVibeAcp(acpPair.statePath, acpPair.logPath);
    installFakeAppServer(appPair.statePath, appPair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s2-bswitch";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(result);
    expect(countSpawns(acpPair.logPath)).toBe(0);
    expect(countInbound(acpPair.logPath, "session/prompt")).toBe(0);
    expect(countSpawns(appPair.logPath)).toBeGreaterThanOrEqual(1);
    expectRefreshWithNetwork(refreshMock);
  }, 30000);

  it("refuses an endpoint switch without opening the child", async () => {
    seedWarmStore(scopeSharedA, [ONE, TWO]);
    writeHostLogin();
    const acpPair = freshPair();
    const appPair = freshPair();
    writeFileSync(acpPair.logPath, "");
    writeFileSync(appPair.logPath, "");
    writeState(acpPair.statePath, { identity: identityFor(scopeA), identityError: false });
    writeState(appPair.statePath, {
      signedIn: true,
      apiBase: OTHER_ENDPOINT,
      identity: identityFor(scopeSharedA),
      identityError: false,
      models: [],
    });
    installFakeVibeAcp(acpPair.statePath, acpPair.logPath);
    installFakeAppServer(appPair.statePath, appPair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s2-endpoint";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(result);
    expect(countSpawns(acpPair.logPath)).toBe(0);
    expect(countInbound(acpPair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
  }, 30000);

  it("refuses logout without opening the child", async () => {
    seedWarmStore(scopeSharedA, [ONE, TWO]);
    writeHostLogin();
    removeHostLogin();
    const acpPair = freshPair();
    const appPair = freshPair();
    writeFileSync(acpPair.logPath, "");
    writeFileSync(appPair.logPath, "");
    writeState(acpPair.statePath, { identity: identityFor(scopeA), identityError: false });
    writeState(appPair.statePath, {
      signedIn: false,
      apiBase: SHARED_ENDPOINT,
      identity: null,
      identityError: false,
      models: [],
    });
    installFakeVibeAcp(acpPair.statePath, acpPair.logPath);
    installFakeAppServer(appPair.statePath, appPair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s2-logout";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(result);
    expect(countSpawns(acpPair.logPath)).toBe(0);
    expect(countInbound(acpPair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
  }, 30000);

  it("refuses when app server identity is null", async () => {
    seedWarmStore(scopeSharedA, [ONE, TWO]);
    writeHostLogin();
    const acpPair = freshPair();
    const appPair = freshPair();
    writeFileSync(acpPair.logPath, "");
    writeFileSync(appPair.logPath, "");
    writeState(acpPair.statePath, { identity: identityFor(scopeA), identityError: false });
    writeState(appPair.statePath, {
      signedIn: true,
      apiBase: SHARED_ENDPOINT,
      identity: null,
      identityError: false,
      models: [],
    });
    installFakeVibeAcp(acpPair.statePath, acpPair.logPath);
    installFakeAppServer(appPair.statePath, appPair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s2-null";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(result);
    expect(countSpawns(acpPair.logPath)).toBe(0);
    expect(countInbound(acpPair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
  }, 30000);

  it("allows a matching scope via the app server without refresh", async () => {
    seedWarmStore(scopeSharedA, [ONE, TWO]);
    writeHostLogin();
    const acpPair = freshPair();
    const appPair = freshPair();
    writeFileSync(acpPair.logPath, "");
    writeFileSync(appPair.logPath, "");
    writeState(acpPair.statePath, { identity: identityFor(scopeA), identityError: false });
    writeState(appPair.statePath, {
      signedIn: true,
      apiBase: SHARED_ENDPOINT,
      identity: identityFor(scopeSharedA),
      identityError: false,
      models: [],
    });
    installFakeVibeAcp(acpPair.statePath, acpPair.logPath);
    installFakeAppServer(appPair.statePath, appPair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s2-ok";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("stop");
    expect(countSpawns(acpPair.logPath)).toBe(1);
    expect(countInbound(acpPair.logPath, "session/prompt")).toBe(1);
    expect(countSpawns(appPair.logPath)).toBeGreaterThanOrEqual(1);
    expect(refreshMock).not.toHaveBeenCalled();
  }, 30000);
});

describe("session reuse proves scope before sending", () => {
  it("reuses the parked child for the same account", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s3-reuse-ok";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(countSpawns(pair.logPath)).toBe(1);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(1);
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expect(second.stopReason).toBe("stop");
    expect(countSpawns(pair.logPath)).toBe(1);
    expect(countInbound(pair.logPath, "_identity/read")).toBe(2);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(2);
    const entries = readLogEntries(pair.logPath);
    const lastIdentity = lastIndexOfMethod(entries, "_identity/read");
    const lastPrompt = lastIndexOfMethod(entries, "session/prompt");
    expect(lastIdentity).toBeGreaterThanOrEqual(0);
    expect(lastPrompt).toBeGreaterThan(lastIdentity);
    expect(refreshMock).not.toHaveBeenCalled();
    expect(activeCliProcessCount()).toBe(1);
  }, 30000);

  it("refuses an account switch before reusing the parked child", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s3-bswitch";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(countSpawns(pair.logPath)).toBe(1);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(1);
    replaceHostLogin();
    writeState(pair.statePath, { identity: identityFor(scopeB), identityError: false });
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(second);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(1);
    expect(countSpawns(pair.logPath)).toBe(1);
    expect(countInbound(pair.logPath, "_identity/read")).toBe(2);
    expect(activeCliProcessCount()).toBe(0);
    expectRefreshWithNetwork(refreshMock);
  }, 30000);

  it("refuses a missing login before reusing the parked child", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s3-logout";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(countInbound(pair.logPath, "session/prompt")).toBe(1);
    removeHostLogin();
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(second);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(1);
    expect(activeCliProcessCount()).toBe(0);
    expectRefreshWithNetwork(refreshMock);
  }, 30000);

  it("refuses when identity becomes unreadable before reuse", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s3-503";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(countInbound(pair.logPath, "session/prompt")).toBe(1);
    writeState(pair.statePath, { identity: null, identityError: false });
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(second);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(1);
    expect(countInbound(pair.logPath, "_identity/read")).toBe(2);
    expect(activeCliProcessCount()).toBe(0);
    expectRefreshWithNetwork(refreshMock);
  }, 30000);
});

describe("cleared or missing saved scope", () => {
  it("refuses immediately with an empty store", async () => {
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeA), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s4-empty";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(result);
    expect(countSpawns(pair.logPath)).toBe(0);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("refuses a mismatch with zero prompts in strict mode too", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    writeHostLogin();
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    process.env[STRICT_ENV] = "1";
    const pair = freshPair();
    writeFileSync(pair.logPath, "");
    writeState(pair.statePath, { identity: identityFor(scopeB), identityError: false });
    installFakeVibeAcp(pair.statePath, pair.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "vr-s4-strict";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expectRefusalWithCommands(result);
    expect(countInbound(pair.logPath, "session/prompt")).toBe(0);
    expectRefreshWithNetwork(refreshMock);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);
});
