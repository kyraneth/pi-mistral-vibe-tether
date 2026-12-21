import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryAllowance } from "pi-tether-core/allowance";
import extensionDefault from "../index.js";
import { setVibeCatalog, type VibeModelSpec } from "../src/catalog.js";
import { setActiveCatalogScope } from "../src/model-discovery.js";
import { retireAllCliProcesses } from "../src/cli-process.js";
import { stopHandoffBroker } from "../src/handoff-broker.js";
import { cleanupRuntimeDir, resetRuntimeDirForTests } from "../src/runtime-dir.js";
import { resetStatusForTests, cliStatusLine } from "../src/cli-status.js";
import { resetLoginFaultForTests } from "../src/login.js";
import { resetDisclosuresForTests } from "../src/degradations.js";

export const PROVIDER_ID = "mistral-vibe";
export const MODEL: any = {
  id: "mistral-large-4-0",
  provider: PROVIDER_ID,
  api: PROVIDER_ID,
  baseUrl: "pi-mistral-vibe-tether",
  input: ["text"],
  cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0.07 },
  reasoning: false,
  contextWindow: 384000,
  maxTokens: 262144,
};
export const SPEC: VibeModelSpec = {
  id: "mistral-large-4-0",
  name: "Mistral Large 4.0",
  rawContextWindow: 1_048_576,
  vibeAutoCompactThreshold: 400_000,
  contextWindow: 384_000,
  maxTokens: 262_144,
  supportsImages: false,
  effortLevels: ["low", "medium", "high"],
  effortLevelsKnown: true,
  cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0.07 },
  costKnown: true,
};
export const DEFAULT_SCOPE = {
  endpoint: "https://api.mistral.ai/v1",
  accountId: "acct-base",
  workspaceId: "ws-base",
  organizationId: "org-base",
};

export const FAKE_SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const controlPath = process.env.FAKE_VIBE_CONTROL;
const logPath = process.env.FAKE_VIBE_LOG;
function log(entry) { if (logPath) try { fs.appendFileSync(logPath, JSON.stringify(entry) + "\n"); } catch {} }
function send(obj) { try { process.stdout.write(JSON.stringify(obj) + "\n"); } catch {} }
function control() { try { return JSON.parse(fs.readFileSync(controlPath, "utf8")); } catch { return {}; } }
const rl = createInterface({ input: process.stdin });
let configOptions = [
  { id: "agent", currentValue: "default", options: [{ value: "default" }, { value: "pi" }] },
  { id: "mode", currentValue: "auto", options: [{ value: "ask" }, { value: "auto" }] },
  { id: "model", currentValue: "mistral-large-4-0", options: [{ value: "mistral-large-4-0" }] },
  { id: "thinking", currentValue: "low", options: [{ value: "off" }, { value: "low" }, { value: "medium" }, { value: "high" }] },
];
let sessionId = "acp-fake-" + process.pid;
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const { id, method, params } = msg;
  if (method === "initialize") {
    log({ pid: process.pid, method });
    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "vibe-acp", version: "3.1.5" } } });
    return;
  }
  if (method === "session/new") {
    log({ pid: process.pid, method });
    send({ jsonrpc: "2.0", id, result: { sessionId, configOptions } });
    return;
  }
  if (method === "session/set_mode") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "session/set_config_option") {
    const option = configOptions.find((o) => o.id === params.configId);
    if (option) option.currentValue = params.value;
    send({ jsonrpc: "2.0", id, result: { configOptions } });
    return;
  }
  if (method === "session/cancel") { return; }
  if (method === "_account/read") {
    const state = control();
    log({ pid: process.pid, method, sessionId: params && params.sessionId });
    if (state.accountDelayMs) await new Promise((r) => setTimeout(r, state.accountDelayMs));
    if (state.accountError) {
      send({ jsonrpc: "2.0", id, error: state.accountError });
      return;
    }
    const account = state.account === undefined
      ? { status: "ready", plan: { kind: "chat", name: "Vibe EDU", title: "Vibe Education" }, budget: { usagePercentage: 42, resetAt: "2027-12-01T00:00:00Z", paygEnabled: false }, apiKey: { preview: "PREVIEW-CANARY-xyz" } }
      : state.account;
    send({ jsonrpc: "2.0", id, result: account });
    return;
  }
  if (method === "_identity/read") {
    const state = control();
    log({ pid: process.pid, method, sessionId: params && params.sessionId });
    if (state.identityDelayMs) await new Promise((r) => setTimeout(r, state.identityDelayMs));
    if (state.identityError) {
      send({ jsonrpc: "2.0", id, error: state.identityError });
      return;
    }
    const identity = state.identity === undefined
      ? { id: "acct-base", email: "identity-email-canary@example.invalid", first_name: "IdentityFirstCanary", workspace: { id: "ws-base", name: "WorkspaceNameCanary" }, organization: { id: "org-base", name: "OrgNameCanary" } }
      : state.identity;
    send({ jsonrpc: "2.0", id, result: identity });
    return;
  }
  if (method === "session/prompt") {
    const state = control();
    log({ pid: process.pid, method, sessionId, prompt: params && params.prompt });
    if (state.promptError) {
      send({ jsonrpc: "2.0", id, error: state.promptError });
      return;
    }
    if (state.retry) {
      send({ jsonrpc: "2.0", method: "_session/retrying", params: { sessionId, category: state.retry.category, detail: state.retry.detail } });
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0 } } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unsupported" } });
});
process.on("SIGTERM", () => process.exit(0));
`;

let tempDirs: string[] = [];
export function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function writeControl(state: Record<string, unknown>) {
  const path = process.env.FAKE_VIBE_CONTROL!;
  writeFileSync(path, JSON.stringify(state));
}

export function readLog(): any[] {
  const path = process.env.FAKE_VIBE_LOG!;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

export type FakePi = ReturnType<typeof makeFakePi>;
export function makeFakePi(sessionId = "session-a", file: string | null = null) {
  const handlers = new Map<string, any[]>();
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const providers: any[] = [];
  const commands: any[] = [];
  const tools: any[] = [];
  const appended: Array<{ entryType: string; data: any }> = [];
  const branch: any[] = [];
  let leafId: string | null = null;
  let seq = 0;
  const manager = {
    getSessionId: () => sessionId,
    getLeafId: () => leafId,
    getSessionFile: () => file,
    getBranch: () => [...branch],
    getEntries: () => [...branch],
  };
  const events = {
    on(channel: string, handler: (data: unknown) => void) {
      let set = listeners.get(channel);
      if (!set) listeners.set(channel, (set = new Set()));
      set.add(handler);
      return () => set!.delete(handler);
    },
    emit(channel: string, data: unknown) {
      for (const handler of [...(listeners.get(channel) ?? [])]) handler(data);
    },
  };
  const pi: any = {
    events,
    on: (event: string, handler: any) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(handler);
    },
    registerProvider: (...args: any[]) => {
      const a = args[0];
      if (typeof a === "object") providers.push({ id: a.id, provider: a, config: a });
      else providers.push({ id: a, provider: args[1], config: args[1] });
    },
    registerCommand: (name: string, def: any) => commands.push({ name, def }),
    registerTool: (def: any) => tools.push(def),
    registerEntryRenderer: () => {},
    getThinkingLevel: () => "off",
    appendEntry: (entryType: string, data: any) => {
      const id = `e-${++seq}`;
      const entry = { id, parentId: leafId, type: "custom", customType: entryType, data, timestamp: Date.now() };
      leafId = id;
      branch.push(entry);
      appended.push({ entryType, data });
    },
  };
  const ctx: any = {
    sessionManager: manager,
    hasUI: false,
    modelRegistry: undefined,
    ui: { notify() {}, setWidget() {}, onTerminalInput: () => () => {} },
  };
  async function emit(event: string, payload: any = { type: event }, overrideCtx: any = ctx) {
    for (const handler of handlers.get(event) ?? []) await handler(payload, overrideCtx);
  }
  return { pi, providers, commands, tools, handlers, appended, branch, manager, events, ctx, emit, sessionId };
}

export function installFakeAcp(control: Record<string, unknown> = {}) {
  const dir = freshDir("t-fake-allow-");
  const bin = join(dir, "vibe-acp");
  writeFileSync(bin, FAKE_SCRIPT);
  chmodSync(bin, 0o755);
  process.env.PI_MISTRAL_VIBE_TETHER_CLI = bin;
  const controlPath = join(dir, "control.json");
  const logPath = join(dir, "log.jsonl");
  process.env.FAKE_VIBE_CONTROL = controlPath;
  process.env.FAKE_VIBE_LOG = logPath;
  writeControl(control);
  const src = process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME!;
  writeFileSync(join(src, ".env"), "CANARY-NOT-A-REAL-TOKEN\n");
  return { bin, controlPath, logPath };
}

export async function setup(control: Record<string, unknown> = {}, sessionId = "session-a") {
  const fake = installFakeAcp(control);
  setVibeCatalog([SPEC]);
  const p = makeFakePi(sessionId);
  await extensionDefault(p.pi);
  await p.emit("session_start");
  setActiveCatalogScope(DEFAULT_SCOPE as any);
  return { fake, ...p };
}

export async function runTurn(p: FakePi, sessionId = p.sessionId): Promise<any> {
  const stream: any = p.providers[0].config.streamSimple(
    MODEL,
    { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }], tools: [] },
    { sessionId },
  );
  return await stream.result();
}

export async function allowanceRead(
  p: FakePi,
  options: { refresh?: boolean; signal?: AbortSignal } = {},
) {
  const answer = await queryAllowance(p.pi, {
    targets: [{ provider: PROVIDER_ID }],
    refresh: options.refresh ?? true,
    signal: options.signal,
  });
  const result = answer.results.find((entry) => entry.target.provider === PROVIDER_ID);
  if (!result) throw new Error(`missing result: ${JSON.stringify(answer.missing)}`);
  return { answer, result };
}

export function factEntries(p: FakePi): any[] {
  return p.appended
    .filter((entry) => entry.entryType === "pi-tether-core:fact/v1")
    .map((entry) => entry.data);
}

export async function allowanceAfterEach() {
  delete process.env.FAKE_VIBE_CONTROL;
  delete process.env.FAKE_VIBE_LOG;
  delete process.env.PI_MISTRAL_VIBE_TETHER_CLI;
  await retireAllCliProcesses("test-cleanup");
  await stopHandoffBroker();
  cleanupRuntimeDir();
  resetRuntimeDirForTests();
  resetDisclosuresForTests();
  resetStatusForTests();
  resetLoginFaultForTests();
  setVibeCatalog([]);
  setActiveCatalogScope(undefined);
  tempDirs = [];
}
export async function allowanceBeforeEach() { tempDirs = []; }
export { cliStatusLine };
