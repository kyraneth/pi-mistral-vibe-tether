/**
 * Parked child scope retirement and account-change setup refusal.
 *
 * A parked child holds the login it read once at startup. When the
 * catalog scope moves to a different account, or the live login moves
 * under a parked child, that child must not serve another turn under
 * the new account. When a new account rejects a stale model during
 * session setup, the turn must refuse with the plain account-changed
 * message and ask for a catalog refresh instead of surfacing the raw
 * wire refusal.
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
const B_ONLY = "b-only";
const DEFAULT_ENDPOINT = "https://api.mistral.ai/v1";
const SHARED_ENDPOINT = "http://127.0.0.1:41234/shared/v1";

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
const scopeSharedB: Scope = {
  endpoint: SHARED_ENDPOINT,
  accountId: "acct-b",
  workspaceId: "ws-b",
  organizationId: "org-b",
};

const MODEL: any = {
  id: ONE,
  provider: PROVIDER_ID,
  api: PROVIDER_ID,
  baseUrl: "pi-mistral-vibe-tether",
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: true,
  contextWindow: 1_008_576,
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

function freshPair(prefix = "t-bl-"): { dir: string; statePath: string; logPath: string } {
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
    contextWindow: 1_008_576,
    maxTokens: 262144,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function appModel(id: string, source = "catalog"): Record<string, unknown> {
  return {
    alias: id,
    displayName: id,
    maxContextLength: 1048576,
    autoCompactThreshold: 400000,
    supportsImages: true,
    thinkingLevels: ["none", "high"],
    requires: null,
    source,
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

function setHostAccount(account: "a" | "b" | null): void {
  const home = process.env["PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME"]!;
  mkdirSync(home, { recursive: true });
  const envPath = join(home, ".env");
  try {
    rmSync(envPath, { force: true });
  } catch {
    /* best-effort */
  }
  if (account === null) return;
  if (account === "a") {
    writeFileSync(envPath, "MISTRAL_API_KEY=synthetic-a\n");
  } else {
    writeFileSync(envPath, "MISTRAL_API_KEY=synthetic-b\n# rotated\n");
  }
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

function methodOf(entry: any): string | undefined {
  return entry?.method ?? entry?.msg?.method;
}

function spawnEntries(logPath: string): any[] {
  return readLogEntries(logPath).filter((e: any) => e.dir === "spawn");
}

function countSpawns(logPath: string): number {
  return spawnEntries(logPath).length;
}

function inboundEntries(logPath: string): any[] {
  return readLogEntries(logPath).filter((e: any) => e.dir === "in");
}

function countInbound(logPath: string, method: string): number {
  return inboundEntries(logPath).filter((e: any) => methodOf(e) === method).length;
}

function countModelSets(logPath: string): number {
  return inboundEntries(logPath).filter(
    (e: any) => methodOf(e) === "session/set_config_option" && e.configId === "model",
  ).length;
}

function promptEntries(logPath: string): any[] {
  return readLogEntries(logPath).filter((e: any) => e.dir === "prompt");
}

function promptPairs(logPath: string): Array<[number, string]> {
  return promptEntries(logPath).map((e: any) => [e.pid, e.childAccount]);
}

function indexOfInboundMethod(entries: any[], method: string): number {
  let idx = -1;
  entries.forEach((e: any, i: number) => {
    if (e.dir === "in" && methodOf(e) === method) idx = i;
  });
  return idx;
}

function firstIndexOfModelSet(entries: any[]): number {
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.dir === "in" && methodOf(e) === "session/set_config_option" && e.configId === "model") {
      return i;
    }
  }
  return -1;
}

function replyText(result: any): string {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .map((block: any) => (typeof block?.text === "string" ? block.text : ""))
    .join(" ");
}

function errorText(result: any): string {
  return String(result?.errorMessage ?? "");
}

function expectRefreshMock(refreshMock: any): void {
  expect(refreshMock).toHaveBeenCalled();
  const arg = (refreshMock as any).mock.calls[0]?.[0] as any;
  expect(arg).toMatchObject({ providers: [PROVIDER_ID], allowNetwork: true });
}

const IDENTITIES = {
  a: {
    id: "acct-a",
    workspace: { id: "ws-a", name: "Workspace ws-a" },
    organization: { id: "org-a", name: "Organization org-a" },
  },
  b: {
    id: "acct-b",
    workspace: { id: "ws-b", name: "Workspace ws-b" },
    organization: { id: "org-b", name: "Organization org-b" },
  },
};

/* Fake ACP child: reads the staged login file once at startup. */
function vibeAcpScript(statePath: string, logPath: string): string {
  const lines = [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { createInterface } = require('node:readline');",
    "const logPath = " + JSON.stringify(logPath) + ";",
    "const statePath = " + JSON.stringify(statePath) + ";",
    "const identities = " + JSON.stringify(IDENTITIES) + ";",
    "function log(entry){ try{ fs.appendFileSync(logPath, JSON.stringify(entry)+'\\n'); }catch{} }",
    "function readState(){ try{ return JSON.parse(fs.readFileSync(statePath,'utf8')); }catch{ return {}; } }",
    "let childAccount = null;",
    "try{ const raw = fs.readFileSync(path.join(process.env.VIBE_HOME || '', '.env'),'utf8'); const m = raw.match(/synthetic-([ab])/); if(m) childAccount = m[1]; }catch{}",
    "log({dir:'spawn', pid: process.pid, childAccount});",
    "function send(obj){ log({dir:'out', msg:obj}); try{ process.stdout.write(JSON.stringify(obj)+'\\n'); }catch{} }",
    "let sessionId = 'acp-session-1';",
    "let turn = 0;",
    "let configOptions = [",
    "  { id:'agent', currentValue:'default', options:[{value:'default'},{value:'pi'}] },",
    "  { id:'mode', currentValue:'auto', options:[{value:'ask'},{value:'auto'}] },",
    "  { id:'model', currentValue:'mistral-large-4-0', options:[{value:'mistral-large-4-0'},{value:'a-only-one'},{value:'a-only-two'},{value:'b-only'}] },",
    "  { id:'thinking', currentValue:'low', options:[{value:'off'},{value:'low'},{value:'medium'},{value:'high'},{value:'max'}] },",
    "];",
    "let currentModeId = 'auto';",
    "const availableModes = [{id:'ask'},{id:'auto'}];",
    "function usageForTurn(){ if(turn===1) return {inputTokens:1000, outputTokens:100, cachedReadTokens:200}; if(turn===2) return {inputTokens:2600, outputTokens:260, cachedReadTokens:1200}; return {inputTokens:4000, outputTokens:400, cachedReadTokens:2000}; }",
    "function sendUpdate(update){ send({jsonrpc:'2.0', method:'session/update', params:{sessionId, update}}); }",
    "function handlePrompt(id, params){ turn += 1; log({dir:'prompt', pid: process.pid, childAccount}); const blocks = params.prompt || []; const usage = usageForTurn(); sendUpdate({sessionUpdate:'usage_update', used: usage.inputTokens + usage.outputTokens}); sendUpdate({sessionUpdate:'agent_message_chunk', content:{type:'text', text: 'CONTROL_OK:' + String(childAccount)}}); send({jsonrpc:'2.0', id, result:{stopReason:'end_turn', usage}}); }",
    "const rl = createInterface({input: process.stdin});",
    "rl.on('line', (line)=>{",
    "  let msg; try{ msg = JSON.parse(line); }catch{ return; }",
    "  const configId = msg.params ? msg.params.configId : undefined;",
    "  log({dir:'in', pid: process.pid, childAccount, method: msg.method, configId});",
    "  if(msg.method===undefined){ return; }",
    "  if(msg.id===undefined||msg.id===null){ return; }",
    "  const id = msg.id;",
    "  const params = msg.params || {};",
    "  const st = readState();",
    "  if(msg.method==='initialize'){",
    "    send({jsonrpc:'2.0', id, result:{agentInfo:{version:'3.1.5', name:'vibe'}, agentCapabilities:{promptCapabilities:{image:true}}}});",
    "  } else if(msg.method==='session/new'){",
    "    if(st.failSessionNewOnB && childAccount==='b'){ send({jsonrpc:'2.0', id, error:{code:-32603, message:'session unavailable on account B'}}); }",
    "    else if(st.failSessionNewOnA && childAccount==='a'){ send({jsonrpc:'2.0', id, error:{code:-32603, message:'session unavailable on account A'}}); }",
    "    else { send({jsonrpc:'2.0', id, result:{sessionId, configOptions, modes:{availableModes, currentModeId}}}); }",
    "  } else if(msg.method==='session/set_mode'){",
    "    currentModeId = params.modeId;",
    "    const mo = configOptions.find((o)=>o.id==='mode');",
    "    if(mo) mo.currentValue = params.modeId;",
    "    send({jsonrpc:'2.0', id, result:{}});",
    "  } else if(msg.method==='session/set_config_option'){",
    "    if(params.configId==='model' && st.rejectModelOnB && childAccount==='b'){ send({jsonrpc:'2.0', id, error:{code:-32602, message:'Model unavailable on account B'}}); }",
    "    else if(params.configId==='model' && st.rejectModelOnA && childAccount==='a'){ send({jsonrpc:'2.0', id, error:{code:-32602, message:'Model unavailable on account A'}}); }",
    "    else { const opt = configOptions.find((o)=>o.id===params.configId); if(opt) opt.currentValue = params.value; send({jsonrpc:'2.0', id, result:{configOptions}}); }",
    "  } else if(msg.method==='session/prompt'){",
    "    handlePrompt(id, params);",
    "  } else if(msg.method==='_identity/read'){",
    "    if(st.identityError){ send({jsonrpc:'2.0', id, error:{code:-32000, message:'identity unavailable'}}); }",
    "    else if(st.identity===null){ send({jsonrpc:'2.0', id, result:{}}); }",
    "    else if(childAccount && identities[childAccount]){ send({jsonrpc:'2.0', id, result: identities[childAccount]}); }",
    "    else { send({jsonrpc:'2.0', id, result:{}}); }",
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
  const dir = freshDir("t-bl-");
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
    "  log({dir:'in', method: msg.method, msg});",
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
  const dir = freshDir("t-bl-");
  const bin = join(dir, "vibe-app-server");
  writeFileSync(bin, appServerScript(statePath, logPath));
  chmodSync(bin, 0o755);
  process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"] = bin;
  return { bin, dir };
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

async function runRefresh(
  provider: any,
  force: boolean,
  storedScope: Scope,
  storedIds: string[],
): Promise<{ error: unknown; publishCalls: any[] }> {
  const stored = {
    models: storedIds.map((id) => piModelFor(id)),
    checkedAt: Date.now(),
    etag: (discoveryMod as any).serializeVibeScope(storedScope),
  };
  const publishCalls: any[] = [];
  const publish = async (arg: any) => {
    publishCalls.push(arg);
    if (arg?.update) arg.update();
  };
  const ctx: any = {
    allowNetwork: true,
    force,
    signal: new AbortController().signal,
    stored,
    publish,
  };
  let error: unknown;
  try {
    await provider.refreshModels(ctx);
  } catch (e) {
    error = e;
  }
  return { error, publishCalls };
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

describe("B1: parked child scope retirement and reuse guard", () => {
  it("retires parked A child on forced refresh to B and runs turn 2 on a new B child", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("a");
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, {});
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const app = freshPair();
    writeFileSync(app.logPath, "");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeA),
      identityError: false,
      models: [appModel(ONE), appModel(TWO)],
    });
    installFakeAppServer(app.statePath, app.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-1-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(replyText(first)).toContain("CONTROL_OK:a");
    expect(countSpawns(acp.logPath)).toBe(1);
    setHostAccount("b");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeB),
      identityError: false,
      models: [appModel(B_ONLY), appModel(ONE)],
    });
    const { error } = await runRefresh(provider, true, scopeA, [ONE, TWO]);
    expect(error).toBeUndefined();
    expect(activeCliProcessCount()).toBe(0);
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expect(second.stopReason).toBe("stop");
    expect(replyText(second)).toContain("CONTROL_OK:b");
    const spawns = spawnEntries(acp.logPath);
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.pid).not.toBe(spawns[1]?.pid);
    expect(spawns[0]?.childAccount).toBe("a");
    expect(spawns[1]?.childAccount).toBe("b");
    const identityPids = inboundEntries(acp.logPath)
      .filter((e: any) => methodOf(e) === "_identity/read")
      .map((e: any) => e.pid);
    expect(identityPids).toContain(spawns[0]?.pid);
    expect(identityPids).toContain(spawns[1]?.pid);
    expect(promptPairs(acp.logPath)).toEqual([
      [spawns[0]?.pid, "a"],
      [spawns[1]?.pid, "b"],
    ]);
  }, 30000);

  it("retires parked A child on background refresh to B and runs turn 2 on a new B child", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("a");
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, {});
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const app = freshPair();
    writeFileSync(app.logPath, "");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeA),
      identityError: false,
      models: [appModel(ONE), appModel(TWO)],
    });
    installFakeAppServer(app.statePath, app.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-2-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(replyText(first)).toContain("CONTROL_OK:a");
    expect(countSpawns(acp.logPath)).toBe(1);
    setHostAccount("b");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeB),
      identityError: false,
      models: [appModel(B_ONLY), appModel(ONE)],
    });
    const { error } = await runRefresh(provider, false, scopeA, [ONE, TWO]);
    expect(error).toBeUndefined();
    expect(activeCliProcessCount()).toBe(0);
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expect(second.stopReason).toBe("stop");
    expect(replyText(second)).toContain("CONTROL_OK:b");
    const spawns = spawnEntries(acp.logPath);
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.pid).not.toBe(spawns[1]?.pid);
    expect(promptPairs(acp.logPath)).toEqual([
      [spawns[0]?.pid, "a"],
      [spawns[1]?.pid, "b"],
    ]);
  }, 30000);

  it("retires parked A child when refresh observes signed_out, unverified_scope, or switched-scope catalog_failed", async () => {
    const cases = [
      {
        name: "signed_out",
        appState: {
          signedIn: false,
          apiBase: DEFAULT_ENDPOINT,
          identity: null,
          identityError: false,
          models: [],
        },
      },
      {
        name: "unverified_scope",
        appState: {
          signedIn: true,
          apiBase: DEFAULT_ENDPOINT,
          identity: null,
          identityError: false,
          models: [appModel(B_ONLY), appModel(ONE)],
        },
      },
      {
        name: "switched-scope catalog_failed",
        appState: {
          signedIn: true,
          apiBase: DEFAULT_ENDPOINT,
          identity: identityFor(scopeB),
          identityError: false,
          models: [appModel(ONE, "local"), appModel(TWO, "local")],
        },
      },
    ];
    let index = 0;
    for (const entry of cases) {
      index += 1;
      seedWarmStore(scopeA, [ONE, TWO]);
      setHostAccount("a");
      const acp = freshPair();
      writeFileSync(acp.logPath, "");
      writeState(acp.statePath, {});
      installFakeVibeAcp(acp.statePath, acp.logPath);
      const app = freshPair();
      writeFileSync(app.logPath, "");
      writeState(app.statePath, {
        signedIn: true,
        apiBase: DEFAULT_ENDPOINT,
        identity: identityFor(scopeA),
        identityError: false,
        models: [appModel(ONE), appModel(TWO)],
      });
      installFakeAppServer(app.statePath, app.logPath);
      const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
      const sessionId = "bl-3-s" + index;
      const { provider } = await loadExtension(sessionId, refreshMock);
      const first: any = await runExtensionTurn(provider, sessionId, [
        { role: "user", content: "hello", timestamp: Date.now() },
      ]);
      expect(first.stopReason, entry.name).toBe("stop");
      expect(replyText(first)).toContain("CONTROL_OK:a");
      setHostAccount("b");
      writeState(app.statePath, entry.appState);
      await runRefresh(provider, true, scopeA, [ONE, TWO]);
      expect(activeCliProcessCount(), entry.name).toBe(0);
    }
  }, 30000);

  it("never reuses parked A child when expectedScope changes without refreshModels", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("a");
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, {});
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-4-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(replyText(first)).toContain("CONTROL_OK:a");
    expect(countSpawns(acp.logPath)).toBe(1);
    setHostAccount("b");
    (discoveryMod as any).setActiveCatalogScope(scopeB);
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expect(second.stopReason).toBe("stop");
    expect(replyText(second)).toContain("CONTROL_OK:b");
    expect(replyText(second)).not.toContain("CONTROL_OK:a");
    const spawns = spawnEntries(acp.logPath);
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.pid).not.toBe(spawns[1]?.pid);
    expect(spawns[1]?.childAccount).toBe("b");
    const identityEntries = inboundEntries(acp.logPath).filter(
      (e: any) => methodOf(e) === "_identity/read",
    );
    expect(identityEntries.some((e: any) => e.pid === spawns[1]?.pid)).toBe(true);
    expect(promptPairs(acp.logPath)).toEqual([
      [spawns[0]?.pid, "a"],
      [spawns[1]?.pid, "b"],
    ]);
  }, 30000);

  it("retires parked A child on custom endpoint after refresh to B and runs turn 2 on a new B child", async () => {
    seedWarmStore(scopeSharedA, [ONE, TWO]);
    setHostAccount("a");
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, {});
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const app = freshPair();
    writeFileSync(app.logPath, "");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: SHARED_ENDPOINT,
      identity: identityFor(scopeSharedA),
      identityError: false,
      models: [appModel(ONE), appModel(TWO)],
    });
    installFakeAppServer(app.statePath, app.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-5-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(replyText(first)).toContain("CONTROL_OK:a");
    setHostAccount("b");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: SHARED_ENDPOINT,
      identity: identityFor(scopeSharedB),
      identityError: false,
      models: [appModel(B_ONLY), appModel(ONE)],
    });
    const { error } = await runRefresh(provider, true, scopeSharedA, [ONE, TWO]);
    expect(error).toBeUndefined();
    expect(activeCliProcessCount()).toBe(0);
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expect(second.stopReason).toBe("stop");
    expect(replyText(second)).toContain("CONTROL_OK:b");
    const spawns = spawnEntries(acp.logPath);
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.pid).not.toBe(spawns[1]?.pid);
  }, 30000);

  it("retires all parked old-scope children across sessions when attestation detects switch to B", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("a");
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, {});
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const app = freshPair();
    writeFileSync(app.logPath, "");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeA),
      identityError: false,
      models: [appModel(ONE), appModel(TWO)],
    });
    installFakeAppServer(app.statePath, app.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const s1 = "bl-6-s1";
    const s2 = "bl-6-s2";
    const { provider } = await loadExtension(s1, refreshMock);
    const first: any = await runExtensionTurn(provider, s1, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    const other: any = await runExtensionTurn(provider, s2, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(other.stopReason).toBe("stop");
    setHostAccount("b");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeB),
      identityError: false,
      models: [appModel(B_ONLY), appModel(ONE)],
    });
    const promptsBefore = promptEntries(acp.logPath).length;
    const result: any = await runExtensionTurn(provider, s1, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("error");
    expect(errorText(result)).toContain("/vibe-login");
    expect(errorText(result)).toContain("/vibe-status refresh");
    expect(errorText(result)).toMatch(/account or endpoint changed/i);
    expect(promptEntries(acp.logPath)).toHaveLength(promptsBefore);
    expectRefreshMock(refreshMock);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("preserves parked A child when refresh confirms the same scope A", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("a");
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, {});
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const app = freshPair();
    writeFileSync(app.logPath, "");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeA),
      identityError: false,
      models: [appModel(ONE), appModel(TWO)],
    });
    installFakeAppServer(app.statePath, app.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-7-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    const { error } = await runRefresh(provider, true, scopeA, [ONE, TWO]);
    expect(error).toBeUndefined();
    expect(activeCliProcessCount()).toBe(1);
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expect(second.stopReason).toBe("stop");
    expect(replyText(second)).toContain("CONTROL_OK:a");
    const spawns = spawnEntries(acp.logPath);
    expect(spawns).toHaveLength(1);
    expect(promptPairs(acp.logPath)).toEqual([
      [spawns[0]?.pid, "a"],
      [spawns[0]?.pid, "a"],
    ]);
  }, 30000);

  it("preserves and reuses parked A child on custom endpoint when refresh confirms the same scope", async () => {
    seedWarmStore(scopeSharedA, [ONE, TWO]);
    setHostAccount("a");
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, {});
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const app = freshPair();
    writeFileSync(app.logPath, "");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: SHARED_ENDPOINT,
      identity: identityFor(scopeSharedA),
      identityError: false,
      models: [appModel(ONE), appModel(TWO)],
    });
    installFakeAppServer(app.statePath, app.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-12-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const first: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(first.stopReason).toBe("stop");
    expect(replyText(first)).toContain("CONTROL_OK:a");
    expect(countSpawns(acp.logPath)).toBe(1);
    const { error } = await runRefresh(provider, true, scopeSharedA, [ONE, TWO]);
    expect(error).toBeUndefined();
    expect(activeCliProcessCount()).toBe(1);
    const second: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
      first,
      { role: "user", content: "again", timestamp: Date.now() },
    ]);
    expect(second.stopReason).toBe("stop");
    expect(replyText(second)).toContain("CONTROL_OK:a");
    expect(countSpawns(acp.logPath)).toBe(1);
    expect(activeCliProcessCount()).toBe(1);
  }, 30000);
});

describe("B2: account B rejecting stale A model during ACP setup", () => {
  it("refuses with plain account-changed message and triggers refresh when B rejects A model during ACP setup", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("b");
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, { rejectModelOnB: true });
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-8-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("error");
    const msg = errorText(result);
    expect(msg).toMatch(/account or endpoint changed/i);
    expect(msg).toContain("/vibe-login");
    expect(msg).toContain("/vibe-status refresh");
    expect(msg).not.toContain("refused model");
    expect(msg).not.toContain("-32602");
    expectRefreshMock(refreshMock);
    expect(countInbound(acp.logPath, "_identity/read")).toBeGreaterThanOrEqual(1);
    expect(countModelSets(acp.logPath)).toBe(0);
    expect(countInbound(acp.logPath, "session/prompt")).toBe(0);
    expect(promptEntries(acp.logPath)).toHaveLength(0);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("refuses with plain account-changed message under strict mode too when B rejects A model", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("b");
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    process.env[STRICT_ENV] = "1";
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, { rejectModelOnB: true });
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-9-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("error");
    const msg = errorText(result);
    expect(msg).toMatch(/account or endpoint changed/i);
    expect(msg).toContain("/vibe-login");
    expect(msg).toContain("/vibe-status refresh");
    expect(msg).not.toContain("refused model");
    expect(msg).not.toContain("-32602");
    expectRefreshMock(refreshMock);
    expect(countInbound(acp.logPath, "_identity/read")).toBeGreaterThanOrEqual(1);
    expect(countModelSets(acp.logPath)).toBe(0);
    expect(countInbound(acp.logPath, "session/prompt")).toBe(0);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("surfaces genuine model refusal on same account A after identity matches", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("a");
    delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, { rejectModelOnA: true });
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-10-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("error");
    const msg = errorText(result);
    expect(msg).toContain("refused model " + ONE);
    expect(msg).not.toMatch(/account or endpoint changed/i);
    const entries = readLogEntries(acp.logPath);
    const identityIdx = indexOfInboundMethod(entries, "_identity/read");
    const modelIdx = firstIndexOfModelSet(entries);
    expect(identityIdx).toBeGreaterThanOrEqual(0);
    expect(modelIdx).toBeGreaterThanOrEqual(0);
    expect(identityIdx).toBeLessThan(modelIdx);
    expect(countInbound(acp.logPath, "session/prompt")).toBe(0);
    expect(promptEntries(acp.logPath)).toHaveLength(0);
    expect(refreshMock).not.toHaveBeenCalled();
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);

  it("falls back to app-server attestation when session/new fails on switched account B", async () => {
    seedWarmStore(scopeA, [ONE, TWO]);
    setHostAccount("b");
    const acp = freshPair();
    writeFileSync(acp.logPath, "");
    writeState(acp.statePath, { failSessionNewOnB: true });
    installFakeVibeAcp(acp.statePath, acp.logPath);
    const app = freshPair();
    writeFileSync(app.logPath, "");
    writeState(app.statePath, {
      signedIn: true,
      apiBase: DEFAULT_ENDPOINT,
      identity: identityFor(scopeB),
      identityError: false,
      models: [appModel(B_ONLY), appModel(ONE)],
    });
    installFakeAppServer(app.statePath, app.logPath);
    const refreshMock = vi.fn(async () => ({ aborted: false, errors: new Map() }));
    const sessionId = "bl-11-s1";
    const { provider } = await loadExtension(sessionId, refreshMock);
    const result: any = await runExtensionTurn(provider, sessionId, [
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    expect(result.stopReason).toBe("error");
    const msg = errorText(result);
    expect(msg).toMatch(/account or endpoint changed/i);
    expect(msg).toContain("/vibe-login");
    expect(msg).toContain("/vibe-status refresh");
    expect(countInbound(acp.logPath, "session/prompt")).toBe(0);
    expect(promptEntries(acp.logPath)).toHaveLength(0);
    expectRefreshMock(refreshMock);
    expect(activeCliProcessCount()).toBe(0);
  }, 30000);
});
