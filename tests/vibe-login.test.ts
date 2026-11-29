import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { AcpClient, CLIENT_CAPABILITIES, CLIENT_INFO } from "../src/acp-client.js";
import { cliStatus, cliStatusLine, formatLoginAccountSummary, recordStatus, vibeBudgetWarning } from "../src/cli-status.js";
import { parseAccountInfo, queryVibeAccountStatus } from "../src/cli-process.js";
import { cliEnvironment, forceKillProcess, CLI_ENV } from "../src/process-manager.js";
import { hostVibeHomePath } from "../src/data-dir.js";
import { cleanupRuntimeDir, resetRuntimeDirForTests, runtimeDir } from "../src/runtime-dir.js";
import { resetStatusForTests } from "../src/cli-status.js";
import { resetLoginFaultForTests } from "../src/login.js";
import { STRICT_ENV, resetDisclosuresForTests } from "../src/degradations.js";
import { stopHandoffBroker } from "../src/handoff-broker.js";
import { takeStartupNotices } from "../src/startup-notices.js";
import { LOGIN_WIDGET_KEY, runVibeLogin } from "../src/vibe-login.js";
import { vibeCatalog } from "../src/catalog.js";
import { serializeVibeScope } from "../src/model-discovery.js";
import { createModels, InMemoryModelsStore } from "@earendil-works/pi-ai";

import extensionDefault from "../index.js";

const tempDirs: string[] = [];

function track<T extends string>(dir: T): T {
  tempDirs.push(dir);
  return dir;
}

function freshDir(prefix: string): string {
  return track(mkdtempSync(join(tmpdir(), prefix)));
}

function writeHostLogin(secret = "TOPSECRET-host-value-12345\n") {
  const home = process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME!;
  writeFileSync(join(home, ".env"), secret);
  return home;
}

const HOST_SECRET_HYPHEN = "TOPSECRET-host-value-12345\n";
const PREVIEW_HYPHEN = "preview-secret-value-12345";

const SIGN_IN_URL = "https://example.com/sign-in?attempt=login-1";

const FAKE_LOGIN_SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const scenario = process.env.FAKE_LOGIN_SCENARIO || "login-success";
const logPath = process.env.FAKE_LOGIN_LOG || "";
function log(entry) {
  if (!logPath) return;
  try { fs.appendFileSync(logPath, JSON.stringify(entry) + "\n"); } catch {}
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
const configPath = require("node:path").join(process.env.VIBE_HOME || "", "config.toml");
const tenantConfig = fs.existsSync(configPath) && fs.readFileSync(configPath, "utf8").includes("https://tenant.example.invalid");
log({ dir: "boot", cwd: process.cwd(), vibeHome: process.env.VIBE_HOME || "", tenantConfig });
let sessionId = "login-session-1";
let configOptions = [
  { id: "mode", currentValue: "ask", options: [{ value: "ask" }] },
  { id: "agent", currentValue: "ask", options: [{ value: "pi" }, { value: "ask" }] },
  { id: "model", currentValue: "ask", options: [{ value: "mistral-large-4-0" }] },
  { id: "thinking", currentValue: "low", options: [{ value: "low" }] },
];
if (scenario === "acp-deepseek" || scenario === "write-host-deepseek" || scenario === "acp-deepseek-concurrent") {
  configOptions = [
    { id: "mode", currentValue: "ask", options: [{ value: "ask" }] },
    { id: "agent", currentValue: "ask", options: [{ value: "pi" }, { value: "ask" }] },
    { id: "model", currentValue: "deepseek-v4-1-flash-1017", options: [{ value: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash" }, { value: "zai-glm-5-3", name: "GLM 5.3" }] },
    { id: "thinking", currentValue: "max", options: [{ value: "off" }, { value: "low" }, { value: "high" }, { value: "max" }] },
  ];
}
function writeHostLoginWorkspace() {
  try {
    const home = process.env.VIBE_HOME || "";
    if (!home) return;
    const file = require("node:path").join(home, "model_catalog_cache.json");
    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    const now = Math.floor(Date.now() / 1000);
    existing["loginWorkspace"] = {
      stored_at_timestamp: now - 100,
      payload: { models: [
        { id: "deepseek-v4-1-flash-1017", label: "DeepSeek V4.1 Flash", provider: "mistral", max_context_length: 1048576, parameters: { reasoning: ["none", "low", "high", "max"], auto_compact_threshold: 400000 }, capabilities: { vision: true }, requires: null },
        { id: "zai-glm-5-3", label: "GLM 5.3", provider: "mistral", max_context_length: 1048576, parameters: { reasoning: ["low", "high", "max"], auto_compact_threshold: 400000 }, capabilities: { vision: false }, requires: null },
      ] },
    };
    fs.writeFileSync(file, JSON.stringify(existing));
    log({ dir: "host-write" });
  } catch {}
}
function accountResult() {
  const preview = "preview-secret-value-12345";
  if (scenario === "api-plan") return { status: "ready", plan: { kind: "api", name: "API", title: null }, plan_offer: null, api_key: { preview, scope: "workspace", access_scope: null }, budget: null };
  if (scenario === "free-plan") return { status: "ready", plan: { kind: "chat", name: "FREE", title: null }, plan_offer: null, api_key: { preview, scope: "workspace", access_scope: null }, budget: null };
  if (scenario === "offer-plan") return { status: "ready", plan: { kind: "chat", name: "Pro", title: "Vibe Pro" }, plan_offer: { kind: "switch_api_key", url: "https://example.com/switch" }, api_key: { preview, scope: "workspace", access_scope: null }, budget: null };
  if (scenario === "unavailable") return { status: "unavailable", plan: null, plan_offer: null, api_key: null, budget: null };
  if (scenario === "missing-key") return { status: "missing_key", plan: null, plan_offer: null, api_key: null, budget: null };
  if (scenario === "usage-present") return { status: "ready", plan: { kind: "api", name: "API", title: null }, plan_offer: null, api_key: { preview, scope: "workspace", access_scope: null }, budget: { usage_percentage: 10, reset_at: "2026-12-01T00:00:00Z", payg_enabled: false } };
  if (scenario === "legacy-paid") return { plan: { name: "Pro", title: "Vibe Pro" }, budget: null, keyScope: "vibe:read", accessScope: "full" };
  if (scenario === "legacy-free") return { plan: { name: "FREE", title: null }, budget: null, keyScope: "vibe:read", accessScope: "full" };
  if (scenario === "empty-plan") return { status: "ready", plan: null, plan_offer: null, api_key: null, budget: null };
  return { status: "ready", plan: { kind: "chat", name: "Pro", title: "Vibe Pro" }, plan_offer: null, api_key: { preview, scope: "workspace", access_scope: "full" }, budget: null };
}
function identityResult() {
  const email = ["alice", "example", "com"].join("@");
  if (scenario === "legacy-paid" || scenario === "legacy-free") return { workspace: "workspace-1", organization: "org-1", keyScope: "vibe:read", accessScope: "full" };
  if (scenario === "unavailable" || scenario === "missing-key") return { id: "identity-1", email, first_name: "Test", last_name: "User", workspace: { id: "ws-1", name: "Test Workspace" }, organization: { id: "org-1", name: "Test Org" } };
  return { id: "identity-1", email, first_name: "Test", last_name: "User", workspace: { id: "ws-1", name: "Test Workspace" }, organization: { id: "org-1", name: "Test Org" } };
}
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined || msg.id === null) {
    log({ dir: "notification", method: msg.method, params: msg.params });
    return;
  }
  const id = msg.id;
  const params = msg.params || {};
  if (msg.method === "initialize") {
    log({ dir: "initialize", clientCapabilities: params.clientCapabilities, cwd: process.cwd(), env: { VIBE_HOME: process.env.VIBE_HOME, VIBE_ENABLE_MCP: process.env.VIBE_ENABLE_MCP, VIBE_ENABLE_UPDATE_CHECKS: process.env.VIBE_ENABLE_UPDATE_CHECKS, VIBE_ENABLE_AUTO_UPDATE: process.env.VIBE_ENABLE_AUTO_UPDATE, VIBE_ENABLE_TELEMETRY: process.env.VIBE_ENABLE_TELEMETRY, VIBE_TEST_DISABLE_KEYRING: process.env.VIBE_TEST_DISABLE_KEYRING, VIBE_DISABLED_TOOLS: process.env.VIBE_DISABLED_TOOLS, VIBE_SESSION_LOGGING__ENABLED: process.env.VIBE_SESSION_LOGGING__ENABLED, MISTRAL_API_KEY: process.env.MISTRAL_API_KEY ?? null } });
    if (scenario === "no-delegated") {
      send({ jsonrpc: "2.0", id, result: { agentInfo: { version: "3.1.5", name: "vibe" }, agentCapabilities: {} } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { agentInfo: { version: "3.1.5", name: "vibe" }, agentCapabilities: {}, authMethods: [{ id: "browser-auth-delegated", name: "Delegated browser sign-in" }, { id: "browser-auth", name: "Browser sign-in" }] } });
    return;
  }
  if (msg.method === "authenticate") {
    log({ dir: "authenticate", params });
    const meta = params._meta || {};
    if (meta.action === "start") {
      if (scenario === "hang") return;
      if (scenario === "bad-url") {
        send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: "attempt-1", signInUrl: "javascript:bad" } } } });
        return;
      }
      send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: "attempt-1", signInUrl: "https://example.com/sign-in?attempt=login-1", expiresAt: "2026-12-01T00:00:00Z" } } } });
      return;
    }
    if (meta.action === "complete") {
      if (scenario === "hang" || scenario === "cancel-complete") return;
      if (scenario === "tenant-persist-failed") {
        send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: meta.attemptId, persistResult: "completed", persistProviderResult: "completed", persistConsoleBaseUrlResult: "failed", status: "completed" } } } });
        return;
      }
      if (scenario === "provider-persist-failed") {
        send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: meta.attemptId, persistResult: "completed", persistProviderResult: "failed", status: "completed" } } } });
        return;
      }
      if (scenario === "vibe-url-persist-failed") {
        send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: meta.attemptId, persistResult: "completed", persistProviderResult: "completed", persistConsoleBaseUrlResult: "completed", persistVibeBaseUrlResult: "failed", status: "completed" } } } });
        return;
      }
      if (scenario === "tenant-persist-succeeded") {
        send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: meta.attemptId, persistResult: "completed", persistProviderResult: "completed", persistConsoleBaseUrlResult: "completed", persistVibeBaseUrlResult: "completed", status: "completed" } } } });
        return;
      }
      if (scenario === "persist-failed") {
        send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: meta.attemptId, persistResult: "failed", status: "completed" } } } });
        return;
      }
      if (scenario === "save-error") {
        send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: meta.attemptId, persistResult: "save_error: could not save", status: "completed" } } } });
        return;
      }
      send({ jsonrpc: "2.0", id, result: { _meta: { "browser-auth-delegated": { attemptId: meta.attemptId, persistResult: "saved", status: "completed" } } } });
      return;
    }
    send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown authenticate action" } });
    return;
  }
  if (msg.method === "session/new") {
    log({ dir: "session/new", params });
    if (scenario === "write-host-deepseek") writeHostLoginWorkspace();
    if (scenario === "acp-deepseek-concurrent") {
      const file = require("node:path").join(process.env.VIBE_HOME, "model_catalog_cache.json");
      const existing = JSON.parse(fs.readFileSync(file, "utf8"));
      existing.otherWorkspace.stored_at_timestamp = Math.floor(Date.now() / 1000);
      fs.writeFileSync(file + ".other.tmp", JSON.stringify(existing));
      fs.renameSync(file + ".other.tmp", file);
      log({ dir: "other-workspace-host-write" });
    }
    if (scenario === "no-session-new") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { sessionId, configOptions, modes: { availableModes: [{ id: "ask" }], currentModeId: "ask" } } });
    return;
  }
  if (msg.method === "_account/read") {
    log({ dir: "_account/read", params });
    if (scenario === "account-hang") return;
    send({ jsonrpc: "2.0", id, result: accountResult() });
    return;
  }
  if (msg.method === "_identity/read") {
    log({ dir: "_identity/read", params });
    send({ jsonrpc: "2.0", id, result: identityResult() });
    return;
  }
  if (msg.method === "session/set_mode") {
    log({ dir: "set_mode", params });
    const opt = configOptions.find((o) => o.id === "mode");
    if (opt) opt.currentValue = params.modeId;
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (msg.method === "session/set_config_option") {
    log({ dir: "set_config_option", params });
    const opt = configOptions.find((o) => o.id === params.configId);
    if (opt) { opt.currentValue = params.value; if (params.configId === "model") opt.currentValue = params.value; }
    if (params.configId === "model" && !opt) configOptions.push({ id: "model", currentValue: params.value, options: [{ value: params.value }] });
    if (params.configId === "agent" && params.value === "pi") { const a = configOptions.find((o) => o.id === "agent"); if (a) a.currentValue = "pi"; }
    for (const o of configOptions) log({ dir: "config-snapshot", id: o.id, currentValue: o.currentValue });
    if (params.configId === "model") { const m = configOptions.find((o) => o.id === "model"); if (m) m.currentValue = params.value; }
    send({ jsonrpc: "2.0", id, result: { configOptions } });
    return;
  }
  if (msg.method === "session/prompt") {
    log({ dir: "prompt", params: { sessionId: params.sessionId } });
    sendUpdate();
    function sendUpdate() {
      // No intermediate updates needed for parking.
    }
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } } });
    return;
  }
  if (msg.method === "session/cancel") {
    log({ dir: "cancel", params });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unsupported method " + msg.method } });
});
process.on("SIGTERM", () => { log({ dir: "sigterm" }); process.exit(0); });
`;

function installFakeLogin(scenario: string) {
  const dir = freshDir("t-fake-login-");
  const bin = join(dir, "vibe-acp");
  const log = join(dir, "fake-log.jsonl");
  writeFileSync(bin, FAKE_LOGIN_SCRIPT);
  chmodSync(bin, 0o755);
  process.env[CLI_ENV] = bin;
  process.env.FAKE_LOGIN_SCENARIO = scenario;
  process.env.FAKE_LOGIN_LOG = log;
  return { bin, log, dir };
}

function readFakeLog(logPath: string): any[] {
  if (!existsSync(logPath)) return [];
  const text = readFileSync(logPath, "utf8");
  const entries: any[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      /* partial */
    }
  }
  return entries;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

afterEach(async () => {
  delete process.env[CLI_ENV];
  delete process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"];
  delete process.env.FAKE_LOGIN_SCENARIO;
  delete process.env.FAKE_LOGIN_LOG;
  delete process.env.STRICT_ENV;
  delete process.env.PI_MISTRAL_VIBE_TETHER_STRICT;
  try {
    const { retireAllCliProcesses } = await import("../src/cli-process.js");
    await retireAllCliProcesses("test-cleanup");
  } catch {
    /* module may not exist on first red run */
  }
  try {
    await stopHandoffBroker();
  } catch {
    /* noop */
  }
  cleanupRuntimeDir();
  resetRuntimeDirForTests();
  resetStatusForTests();
  resetLoginFaultForTests();
  resetDisclosuresForTests();
  try {
    const { setVibeCatalog } = await import("../src/catalog.js");
    setVibeCatalog([]);
  } catch { /* best effort */ }
  try {
    takeStartupNotices();
  } catch {
    /* noop */
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

describe("vibe login delegated browser flow", () => {
  it("completes delegated sign-in from the source home in an empty private cwd with MCP off", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("login-success");
    process.env.MISTRAL_API_KEY = "shell-key";
    const seen: string[] = [];
    const result: any = await runVibeLogin({
      onSignInUrl: ({ signInUrl }) => {
        seen.push(signInUrl);
      },
    });
    expect(result.status).toBe("completed");
    expect(seen).toEqual([SIGN_IN_URL]);
    expect(result.agentVersion).toBe("3.1.5");
    expect(result.account).toBeDefined();
    expect(result.account.planName).toBe("Pro");
    expect(result.account.planKind).toBe("chat");
    expect(result.account.status).toBe("ready");
    expect(result.account.workspace).toBe("Test Workspace");
    expect(result.account.organization).toBe("Test Org");
    expect(result.account.accountName).toBe("Test User");
    const entries = readFakeLog(fake.log);
    const init = entries.find((e: any) => e.dir === "initialize");
    expect(init).toBeDefined();
    expect(init.clientCapabilities._meta["browser-auth-delegated"]).toBe(true);
    expect(init.cwd).not.toBe(hostVibeHomePath());
    expect([runtimeDir(), realpathSync(runtimeDir())].some((prefix) => init.cwd.startsWith(prefix))).toBe(true);
    expect(init.env.VIBE_HOME).toBe(hostVibeHomePath());
    expect(init.env.VIBE_ENABLE_MCP).toBe("false");
    expect(init.env.VIBE_ENABLE_UPDATE_CHECKS).toBe("false");
    expect(init.env.VIBE_TEST_DISABLE_KEYRING).toBe("1");
    expect(init.env.MISTRAL_API_KEY).toBeNull();
    expect(existsSync(init.cwd)).toBe(false);
    const auths = entries.filter((e: any) => e.dir === "authenticate");
    expect(auths).toHaveLength(2);
    expect(auths[0].params.methodId).toBe("browser-auth-delegated");
    expect(auths[0].params._meta).toEqual({ action: "start" });
    expect(auths[1].params._meta).toEqual({ action: "complete", attemptId: "attempt-1" });
    const accountReads = entries.filter((e: any) => e.dir === "_account/read");
    expect(accountReads.length).toBeGreaterThan(0);
    expect(accountReads[0].params.sessionId).toBe("login-session-1");
    const body = JSON.stringify(result) + JSON.stringify(entries);
    expect(body).not.toContain(HOST_SECRET_HYPHEN.trim());
    expect(body).not.toContain(PREVIEW_HYPHEN);
    expect(readFileSync(join(hostVibeHomePath(), ".env"), "utf8")).toBe(HOST_SECRET_HYPHEN);
    expect(result.budgetWarning).toBeUndefined();
  }, 30_000);

  it("propagates an explicit source home to the post-login account probe without the source env var", async () => {
    const customDir = freshDir("t-custom-source-");
    writeFileSync(join(customDir, ".env"), HOST_SECRET_HYPHEN);
    delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    const fake = installFakeLogin("login-success");
    const result: any = await runVibeLogin({ sourceVibeHome: customDir });
    expect(result.status).toBe("completed");
    expect(result.account).toBeDefined();
    expect(result.account.planName).toBe("Pro");
    expect(result.accountError).toBeUndefined();
    const entries = readFakeLog(fake.log);
    const inits = entries.filter((e: any) => e.dir === "initialize");
    expect(inits.length).toBeGreaterThan(0);
    expect(inits[0].env.VIBE_HOME).toBe(realpathSync(customDir));
    expect(readFileSync(join(customDir, ".env"), "utf8")).toBe(HOST_SECRET_HYPHEN);
    const body = JSON.stringify(result) + JSON.stringify(entries);
    expect(body).not.toContain(HOST_SECRET_HYPHEN.trim());
    expect(body).not.toContain(PREVIEW_HYPHEN);
  }, 30_000);

  it("never reads or prints credential preview bytes", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const notes: string[] = [];
    const result: any = await runVibeLogin({
      onSignInUrl: ({ signInUrl }) => notes.push(signInUrl),
    });
    const summary = formatLoginAccountSummary(result.account);
    const combined = JSON.stringify(result) + summary + notes.join(" ");
    expect(combined).not.toContain(PREVIEW_HYPHEN);
    expect(combined).not.toContain(HOST_SECRET_HYPHEN.trim());
    expect(combined).not.toContain("preview");
    expect(result.account).not.toHaveProperty("preview");
  }, 30_000);

  it("respects vendor VIBE_HOME when no tether-specific override exists", async () => {
    const saved = { HOME: process.env.HOME, VIBE_HOME: process.env.VIBE_HOME };
    process.env.HOME = freshDir("t-vendor-home-test-");
    process.env.VIBE_HOME = freshDir("t-vendor-home-vendor-");
    delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    const fake = installFakeLogin("no-delegated");
    try {
      expect((await runVibeLogin()).status).toBe("fallback");
      const boot = readFakeLog(fake.log).find((row) => row.dir === "boot");
      expect(boot.vibeHome).toBe(realpathSync(process.env.VIBE_HOME!));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("normalizes a relative vendor VIBE_HOME before spawning the login child", async () => {
    const savedVendor = process.env.VIBE_HOME;
    delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    process.env.VIBE_HOME = "relative-vendor-home";
    const fake = installFakeLogin("no-delegated");
    try {
      expect((await runVibeLogin()).status).toBe("fallback");
      const boot = readFakeLog(fake.log).find((row) => row.dir === "boot");
      expect(isAbsolute(boot.vibeHome)).toBe(true);
      expect(boot.vibeHome).toBe(join(process.cwd(), "relative-vendor-home"));
    } finally {
      if (savedVendor === undefined) delete process.env.VIBE_HOME;
      else process.env.VIBE_HOME = savedVendor;
    }
  });

  it("resolves a symlinked vendor home through parent traversal", async () => {
    const savedVendor = process.env.VIBE_HOME;
    const savedSource = process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    const root = freshDir("t-home-symlink-");
    const relativeBase = join(root, "link-base");
    const targetBase = join(root, "symlink-target");
    mkdirSync(join(targetBase, "child"), { recursive: true });
    mkdirSync(join(targetBase, "chosen"));
    mkdirSync(join(relativeBase, "chosen"), { recursive: true });
    symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
    delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    process.env.VIBE_HOME = `${relativeBase}/link/../chosen`;
    const fake = installFakeLogin("no-delegated");
    try {
      expect((await runVibeLogin()).status).toBe("fallback");
      const boot = readFakeLog(fake.log).find((row) => row.dir === "boot");
      expect(boot.vibeHome).toBe(realpathSync(join(targetBase, "chosen")));
    } finally {
      if (savedVendor === undefined) delete process.env.VIBE_HOME;
      else process.env.VIBE_HOME = savedVendor;
      if (savedSource === undefined) delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
      else process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME = savedSource;
    }
  }, 30_000);

  it("resolves a symlinked source override through parent traversal over the vendor home", async () => {
    const savedVendor = process.env.VIBE_HOME;
    const savedSource = process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    const root = freshDir("t-home-override-");
    const relativeBase = join(root, "link-base");
    const targetBase = join(root, "symlink-target");
    mkdirSync(join(targetBase, "child"), { recursive: true });
    mkdirSync(join(targetBase, "chosen"));
    mkdirSync(join(relativeBase, "chosen"), { recursive: true });
    symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
    const vendor = freshDir("t-home-vendor-");
    process.env.VIBE_HOME = vendor;
    process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME = `${relativeBase}/link/../chosen`;
    const fake = installFakeLogin("no-delegated");
    try {
      expect((await runVibeLogin()).status).toBe("fallback");
      const boot = readFakeLog(fake.log).find((row) => row.dir === "boot");
      expect(boot.vibeHome).toBe(realpathSync(join(targetBase, "chosen")));
    } finally {
      if (savedVendor === undefined) delete process.env.VIBE_HOME;
      else process.env.VIBE_HOME = savedVendor;
      if (savedSource === undefined) delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
      else process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME = savedSource;
    }
  }, 30_000);

  it("resolves an explicit source home through parent traversal", async () => {
    const root = freshDir("t-home-explicit-");
    const relativeBase = join(root, "link-base");
    const targetBase = join(root, "symlink-target");
    mkdirSync(join(targetBase, "child"), { recursive: true });
    mkdirSync(join(targetBase, "chosen"));
    mkdirSync(join(relativeBase, "chosen"), { recursive: true });
    symlinkSync(join(targetBase, "child"), join(relativeBase, "link"));
    const fake = installFakeLogin("no-delegated");
    const result: any = await runVibeLogin({ sourceVibeHome: `${relativeBase}/link/../chosen` });
    expect(result.status).toBe("fallback");
    const boot = readFakeLog(fake.log).find((row) => row.dir === "boot");
    expect(boot.vibeHome).toBe(realpathSync(join(targetBase, "chosen")));
  }, 30_000);

  it("post-login account probe retains the sign-in tenant configuration in the single authenticated child", async () => {
    const home = writeHostLogin(HOST_SECRET_HYPHEN);
    writeFileSync(join(home, "config.toml"), 'console_base_url = "https://tenant.example.invalid"\n');
    const fake = installFakeLogin("login-success");
    const result: any = await runVibeLogin();
    expect(result.status).toBe("completed");
    expect(result.account).toBeDefined();
    expect(result.account.planName).toBe("Pro");
    const entries = readFakeLog(fake.log);
    const boots = entries.filter((row) => row.dir === "boot");
    expect(boots).toHaveLength(1);
    expect(boots[0].tenantConfig).toBe(true);
    expect(entries.some((e: any) => e.dir === "_account/read")).toBe(true);
    expect(entries.some((e: any) => e.dir === "_identity/read")).toBe(true);
    const init = entries.find((e: any) => e.dir === "initialize");
    expect(init.env.VIBE_DISABLED_TOOLS).toBe('["*"]');
    expect(init.env.VIBE_SESSION_LOGGING__ENABLED).toBe("false");
  });

  it("debug recording does not persist login URL preview or credential frames during sign-in", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const dumpDir = freshDir("t-login-dump-");
    const file = join(dumpDir, "frames.jsonl");
    process.env.PI_MISTRAL_VIBE_TETHER_DUMP = dumpDir;
    try {
      const result = await runVibeLogin();
      expect(result.status).toBe("completed");
      expect(existsSync(file)).toBe(false);
      const dump = existsSync(file) ? readFileSync(file, "utf8") : "";
      const observations = {
        fullFixtureKeyLogged: dump.includes(HOST_SECRET_HYPHEN.trim()),
        fixturePreviewLogged: dump.includes(PREVIEW_HYPHEN),
        fixtureSignInUrlLogged: dump.includes(SIGN_IN_URL),
        authenticateLogged: dump.includes("authenticate"),
        accountLogged: dump.includes("_account/read"),
        identityLogged: dump.includes("_identity/read"),
      };
      expect(observations).toEqual({
        fullFixtureKeyLogged: false,
        fixturePreviewLogged: false,
        fixtureSignInUrlLogged: false,
        authenticateLogged: false,
        accountLogged: false,
        identityLogged: false,
      });
    } finally {
      delete process.env.PI_MISTRAL_VIBE_TETHER_DUMP;
    }
  });

  it("standalone account status does not persist credential frames to debug dumps", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const dumpDir = freshDir("t-account-dump-");
    const file = join(dumpDir, "frames.jsonl");
    process.env.PI_MISTRAL_VIBE_TETHER_DUMP = dumpDir;
    try {
      const info: any = await queryVibeAccountStatus();
      expect(info.planName).toBe("Pro");
      expect(existsSync(file)).toBe(false);
      const dump = existsSync(file) ? readFileSync(file, "utf8") : "";
      expect(dump.includes(PREVIEW_HYPHEN)).toBe(false);
      expect(dump.includes(HOST_SECRET_HYPHEN.trim())).toBe(false);
      expect(dump.includes("_account/read")).toBe(false);
      expect(dump.includes("_identity/read")).toBe(false);
    } finally {
      delete process.env.PI_MISTRAL_VIBE_TETHER_DUMP;
    }
  });

  it("reusable connection dumps normal frames while excluding credential frames", async () => {
    const { activeCliProcessCount } = await import("../src/cli-process.js");
    const { streamViaAcp } = await import("../src/provider.js");
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const dumpDir = freshDir("t-reusable-dump-");
    const file = join(dumpDir, "frames.jsonl");
    process.env.PI_MISTRAL_VIBE_TETHER_DUMP = dumpDir;
    try {
      const model: any = { id: "mistral-large-4-0", provider: "mistral-vibe", api: "mistral-vibe", baseUrl: "pi-mistral-vibe-tether", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: true, contextWindow: 384000, maxTokens: 262144 };
      const context: any = { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }], tools: [] };
      const stream: any = streamViaAcp(model, context, { sessionId: "dump-visible", notify: () => {}, recordDisclosure: () => {} });
      const msg: any = await stream.result();
      expect(msg.stopReason).toBe("stop");
      expect(activeCliProcessCount()).toBeGreaterThan(0);
      const info: any = await queryVibeAccountStatus();
      expect(info.planName).toBe("Pro");
      expect(existsSync(file)).toBe(true);
      const dump = readFileSync(file, "utf8");
      expect(dump.includes("session/prompt")).toBe(true);
      expect(dump.includes("_account/read")).toBe(false);
      expect(dump.includes("_identity/read")).toBe(false);
      expect(dump.includes(PREVIEW_HYPHEN)).toBe(false);
    } finally {
      delete process.env.PI_MISTRAL_VIBE_TETHER_DUMP;
    }
  }, 30_000);

  it("warns when the signed-in plan is an API plan without a Vibe budget", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("api-plan");
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("completed");
    expect(result.budgetWarning).toBeDefined();
    expect(result.budgetWarning).toContain("Vibe budget");
    expect(result.budgetWarning).toContain("/vibe-login");
    expect(result.budgetWarning).toContain("workspace");
  }, 30_000);

  it("warns when the signed-in plan is Free", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("free-plan");
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("completed");
    expect(result.budgetWarning).toBeDefined();
    expect(result.budgetWarning.toLowerCase()).toContain("free");
    expect(result.budgetWarning).toContain("Vibe budget");
  }, 30_000);

  it("warns when an offer asks to switch to an API key", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("offer-plan");
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("completed");
    expect(result.budgetWarning).toBeDefined();
    expect(result.budgetWarning).toContain("Vibe budget");
  }, 30_000);

  it("warns when account status is unavailable", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("unavailable");
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("completed");
    expect(result.budgetWarning).toBeDefined();
    expect(result.budgetWarning).toContain("unavailable");
    expect(result.budgetWarning).toContain("Vibe budget");
  }, 30_000);

  it("does not warn when usage budget is present", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("usage-present");
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("completed");
    expect(result.budgetWarning).toBeUndefined();
    expect(result.account.usagePercentage).toBe(10);
  }, 30_000);

  it("falls back to setup when the delegated method is not advertised", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("no-delegated");
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("fallback");
    expect(result.command).toBe("vibe --setup");
    expect(typeof result.reason).toBe("string");
  }, 30_000);

  it("rejects an unsafe sign-in URL without leaking secrets", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("bad-url");
    await expect(runVibeLogin({})).rejects.toThrow();
  }, 30_000);

  it("treats a save error as a sign-in error", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("save-error");
    await expect(runVibeLogin({})).rejects.toThrow();
  }, 30_000);

  it("ignores strict mode for login", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    process.env[STRICT_ENV] = "1";
    installFakeLogin("login-success");
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("completed");
  }, 30_000);

  it("cancels cleanly on AbortSignal with cancel request, child exit and cwd removal", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("cancel-complete");
    const controller = new AbortController();
    const promise = runVibeLogin({ signal: controller.signal });
    await waitFor(() => readFakeLog(fake.log).some((e: any) => e.dir === "authenticate" && e.params?._meta?.action === "complete"));
    const init = readFakeLog(fake.log).find((e: any) => e.dir === "initialize");
    const loginCwd = init.cwd as string;
    expect(existsSync(loginCwd)).toBe(true);
    expect(statSync(loginCwd).mode & 0o777).toBe(0o700);
    expect(readdirSync(loginCwd).length).toBe(0);
    controller.abort();
    const result: any = await promise;
    expect(result.status).toBe("cancelled");
    const entries = readFakeLog(fake.log);
    const cancels = entries.filter((e: any) => e.dir === "notification" && e.method === "$/cancel_request");
    expect(cancels.length).toBeGreaterThan(0);
    expect(cancels[0].params).toEqual({ requestId: 3 });
    expect(existsSync(loginCwd)).toBe(false);
    expect(entries.some((e: any) => e.dir === "sigterm")).toBe(true);
  }, 30_000);

  it("skips account readout when tenant route persistence fails", async () => {
    const { activeCliProcessCount } = await import("../src/cli-process.js");
    const { streamViaAcp } = await import("../src/provider.js");
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const model: any = { id: "mistral-large-4-0", provider: "mistral-vibe", api: "mistral-vibe", baseUrl: "pi-mistral-vibe-tether", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: true, contextWindow: 384000, maxTokens: 262144 };
    const context: any = { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }], tools: [] };
    const stream: any = streamViaAcp(model, context, { sessionId: "persist-park", notify: () => {}, recordDisclosure: () => {} });
    expect((await stream.result()).stopReason).toBe("stop");
    expect(activeCliProcessCount()).toBe(1);
    const fake = installFakeLogin("tenant-persist-failed");
    recordStatus({ account: { planName: "PreviousPlan", email: ["previous", "example", "com"].join("@") } });
    expect(cliStatus().account).toBeDefined();
    const result: any = await runVibeLogin();
    expect(cliStatus().account).toBeUndefined();
    const entries = readFakeLog(fake.log);
    expect(entries.filter((row) => row.dir === "session/new")).toHaveLength(0);
    expect(entries.filter((row) => row.dir === "_account/read")).toHaveLength(0);
    expect(entries.filter((row) => row.dir === "_identity/read")).toHaveLength(0);
    expect(result.status).toBe("completed");
    expect(result.account).toBeUndefined();
    expect(typeof result.accountError).toBe("string");
    const lower = result.accountError.toLowerCase();
    expect(lower).toMatch(/persist|route/);
    expect(lower).toMatch(/account/);
    expect(lower).toMatch(/skip|not read|not confirm|did not read|was not read|saved/);
    expect(activeCliProcessCount()).toBe(0);
  }, 30_000);

  it("skips account readout when provider persistence fails", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("provider-persist-failed");
    const result: any = await runVibeLogin();
    const entries = readFakeLog(fake.log);
    expect(entries.filter((row) => row.dir === "session/new")).toHaveLength(0);
    expect(entries.filter((row) => row.dir === "_account/read")).toHaveLength(0);
    expect(entries.filter((row) => row.dir === "_identity/read")).toHaveLength(0);
    expect(result.status).toBe("completed");
    expect(result.account).toBeUndefined();
    expect(typeof result.accountError).toBe("string");
    expect(result.accountError.toLowerCase()).toMatch(/persist|route/);
  }, 30_000);

  it("skips account readout when vibe URL persistence fails", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("vibe-url-persist-failed");
    const result: any = await runVibeLogin();
    const entries = readFakeLog(fake.log);
    expect(entries.filter((row) => row.dir === "session/new")).toHaveLength(0);
    expect(entries.filter((row) => row.dir === "_account/read")).toHaveLength(0);
    expect(entries.filter((row) => row.dir === "_identity/read")).toHaveLength(0);
    expect(result.status).toBe("completed");
    expect(result.account).toBeUndefined();
    expect(typeof result.accountError).toBe("string");
    expect(result.accountError.toLowerCase()).toMatch(/persist|route/);
  }, 30_000);

  it("reads account when all persistence results succeed", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("tenant-persist-succeeded");
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("completed");
    expect(result.account).toBeDefined();
    expect(result.account.planName).toBe("Pro");
    const entries = readFakeLog(fake.log);
    expect(entries.filter((row) => row.dir === "_account/read").length).toBeGreaterThan(0);
  }, 30_000);

  it("rejects when credential persistence fails", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("persist-failed");
    await expect(runVibeLogin({})).rejects.toThrow(/persist|fail|save/i);
    const entries = readFakeLog(fake.log);
    expect(entries.filter((row) => row.dir === "_account/read")).toHaveLength(0);
    expect(entries.filter((row) => row.dir === "_identity/read")).toHaveLength(0);
  }, 30_000);

  it("retires parked child when readout after save is cancelled", async () => {
    const { activeCliProcessCount } = await import("../src/cli-process.js");
    const { streamViaAcp } = await import("../src/provider.js");
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const model: any = { id: "mistral-large-4-0", provider: "mistral-vibe", api: "mistral-vibe", baseUrl: "pi-mistral-vibe-tether", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: true, contextWindow: 384000, maxTokens: 262144 };
    const context: any = { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }], tools: [] };
    const stream: any = streamViaAcp(model, context, { sessionId: "pre-login-child", notify: () => {}, recordDisclosure: () => {} });
    expect((await stream.result()).stopReason).toBe("stop");
    expect(activeCliProcessCount()).toBe(1);
    const fake = installFakeLogin("account-hang");
    const aborter = new AbortController();
    const login = runVibeLogin({ signal: aborter.signal });
    try {
      await waitFor(() => readFakeLog(fake.log).some((row) => row.dir === "_account/read"));
      expect(activeCliProcessCount()).toBe(0);
    } finally {
      aborter.abort();
    }
    const result: any = await login;
    expect(result.status).toBe("cancelled");
    expect((result as any).persisted).toBe(true);
    const auths = readFakeLog(fake.log).filter((row) => row.dir === "authenticate");
    expect(auths.at(-1)?.params?._meta?.action).toBe("complete");
    expect(activeCliProcessCount()).toBe(0);
    const init = readFakeLog(fake.log).find((row) => row.dir === "initialize");
    expect(init).toBeDefined();
    expect(existsSync(init.cwd)).toBe(false);
  }, 30_000);
});

describe("account identity parsing for the official nested shapes", () => {
  it("reads nested plan status offer key and workspace fields without preview", () => {
    const email = ["alice", "example", "com"].join("@");
    const account = {
      status: "ready",
      plan: { kind: "chat", name: "Pro", title: "Vibe Pro" },
      plan_offer: { kind: "upgrade_to_pro", url: "https://example.com/upgrade" },
      api_key: { preview: PREVIEW_HYPHEN, scope: "scope-value", access_scope: "access-value" },
      budget: { usage_percentage: 25, reset_at: "2026-12-01T00:00:00Z", payg_enabled: true },
    };
    const identity = {
      id: "identity-1",
      email,
      first_name: "Test",
      last_name: "User",
      workspace: { id: "ws-1", name: "Test Workspace" },
      organization: { id: "org-1", name: "Test Org" },
    };
    const info = parseAccountInfo(account, identity);
    expect(info.planName).toBe("Pro");
    expect(info.planTitle).toBe("Vibe Pro");
    expect(info.planKind).toBe("chat");
    expect(info.status).toBe("ready");
    expect(info.planOfferKind).toBe("upgrade_to_pro");
    expect(info.keyScope).toBe("scope-value");
    expect(info.accessScope).toBe("access-value");
    expect(info.workspace).toBe("Test Workspace");
    expect(info.organization).toBe("Test Org");
    expect(info.accountName).toBe("Test User");
    expect(info.email).toBe(email);
    expect(info.usagePercentage).toBe(25);
    expect(JSON.stringify(info)).not.toContain(PREVIEW_HYPHEN);
  });

  it("still reads the older flat shapes", () => {
    const info = parseAccountInfo(
      { plan: { name: "Vibe EDU", title: "Vibe Education" }, budget: { usagePercentage: 42, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false }, keyScope: "vibe:read", accessScope: "full" },
      { workspace: "workspace-1", organization: "org-1", keyScope: "vibe:read", accessScope: "full" },
    );
    expect(info.planName).toBe("Vibe EDU");
    expect(info.planTitle).toBe("Vibe Education");
    expect(info.usagePercentage).toBe(42);
    expect(info.workspace).toBe("workspace-1");
    expect(info.organization).toBe("org-1");
    expect(info.keyScope).toBe("vibe:read");
    expect(info.accessScope).toBe("full");
  });

  it("keeps the status line format and adds an account line when a name is known", () => {
    const line = cliStatusLine({
      binary: "/bin/vibe",
      agentVersion: "3.1.5",
      agentName: "vibe",
      offeredModels: ["mistral-large-4-0"],
      configured: { model: "mistral-large-4-0" },
      loginLinked: true,
      account: {
        accountName: "Test User",
        email: ["alice", "example", "com"].join("@"),
        planName: "Pro",
        planTitle: "Vibe Pro",
        usagePercentage: 42,
      },
    });
    expect(line).toContain("binary: /bin/vibe");
    expect(line).toContain("account: Test User");
    expect(line).toContain("plan: Pro (Vibe Pro)");
    expect(line).not.toContain(PREVIEW_HYPHEN);
  });

  it("summarizes account metadata without any key material", () => {
    const summary = formatLoginAccountSummary({
      accountName: "Test User",
      planName: "Pro",
      planTitle: "Vibe Pro",
      planKind: "chat",
      status: "ready",
      workspace: "Test Workspace",
      organization: "Test Org",
      usagePercentage: 12,
      resetAt: "2026-12-01T00:00:00Z",
    });
    expect(summary).toContain("Test User");
    expect(summary).toContain("Pro");
    expect(summary).toContain("Test Workspace");
    expect(summary).toContain("Test Org");
    expect(summary).toContain("12");
    expect(summary.toLowerCase()).not.toContain("preview");
  });

  it("decides budget warnings for paid legacy and free legacy names", () => {
    expect(vibeBudgetWarning({ planName: "Pro" })).toBeUndefined();
    expect(vibeBudgetWarning({ planName: "Student" })).toBeUndefined();
    expect(vibeBudgetWarning({ planName: "FREE" })).toBeDefined();
    expect(vibeBudgetWarning({ planKind: "api", planName: "API", keyScope: "workspace" })).toBeDefined();
    expect(vibeBudgetWarning({ status: "unavailable" })).toBeDefined();
    expect(vibeBudgetWarning(undefined)).toBeDefined();
    expect(vibeBudgetWarning({ usagePercentage: 5 })).toBeUndefined();
  });

  it("passes the session id to account reads and falls back without session support", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("no-session-new");
    const info = await queryVibeAccountStatus();
    expect(info.planName).toBe("Pro");
    const entries = readFakeLog(fake.log);
    expect(entries.some((e: any) => e.dir === "session/new")).toBe(true);
    const reads = entries.filter((e: any) => e.dir === "_account/read");
    expect(reads.length).toBeGreaterThan(0);
    expect(reads[0].params).toEqual({});
  }, 30_000);
});

describe("child environment for login", () => {
  it("adds MCP disable only when requested", () => {
    const base = cliEnvironment("/private/vibe-home", { PATH: "/usr/bin" });
    expect(base.VIBE_ENABLE_MCP).toBeUndefined();
    const disabled = cliEnvironment("/private/vibe-home", { PATH: "/usr/bin" }, { disableMcp: true });
    expect(disabled.VIBE_ENABLE_MCP).toBe("false");
  });

  it("adds tool and session-logging disables only when requested", () => {
    const base = cliEnvironment("/private/vibe-home", { PATH: "/usr/bin" });
    expect(base.VIBE_DISABLED_TOOLS).toBeUndefined();
    expect(base.VIBE_SESSION_LOGGING__ENABLED).toBeUndefined();
    expect(base.VIBE_SESSION_LOGGING__GENERATE_TITLES).toBeUndefined();
    const tools = cliEnvironment("/private/vibe-home", { PATH: "/usr/bin" }, { disableTools: true });
    expect(tools.VIBE_DISABLED_TOOLS).toBe('["*"]');
    const logging = cliEnvironment("/private/vibe-home", { PATH: "/usr/bin" }, { disableSessionLogging: true });
    expect(logging.VIBE_SESSION_LOGGING__ENABLED).toBe("false");
    expect(logging.VIBE_SESSION_LOGGING__GENERATE_TITLES).toBe("false");
  });
});

describe("ACP cancel propagation", () => {
  it("writes a cancel request on abort before rejecting", async () => {
    const dir = freshDir("t-acp-cancel-");
    const bin = join(dir, "vibe-acp");
    const log = join(dir, "child-log.jsonl");
    writeFileSync(
      bin,
      String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const logPath = ${JSON.stringify(log)};
function log(entry) { try { fs.appendFileSync(logPath, JSON.stringify(entry) + "\n"); } catch {} }
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined || msg.id === null) { log({ dir: "notification", method: msg.method, params: msg.params }); return; }
  log({ dir: "request", method: msg.method, id: msg.id });
  if (msg.method === "initialize") { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { version: "3.1.5", name: "vibe" } } }) + "\n"); }
  else if (msg.method === "authenticate") { return; }
});
process.on("SIGTERM", () => process.exit(0));
`,
    );
    chmodSync(bin, 0o755);
    process.env[CLI_ENV] = bin;
    const { spawnVibeAcp } = await import("../src/process-manager.js");
    const cwd = freshDir("t-acp-cwd-");
    const vibeHome = freshDir("t-acp-home-");
    const proc = spawnVibeAcp({ cwd, vibeHome });
    const client = new AcpClient(proc, {
      onUpdate() {},
      onPermissionRequest: () => ({ outcome: "denied" as const }),
      onDiagnostic() {},
    });
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: CLIENT_CAPABILITIES, clientInfo: CLIENT_INFO });
    const controller = new AbortController();
    const pending = client.request("authenticate", { methodId: "browser-auth-delegated" }, { signal: controller.signal, cancelOnAbort: true });
    const watched = pending.then(() => new Error("expected abort"), (e: unknown) => e as Error);
    await waitFor(() => readFakeLog(log).some((e: any) => e.dir === "request" && e.method === "authenticate"));
    controller.abort();
    const err = await watched;
    expect(err.message).toContain("aborted");
    await waitFor(() => readFakeLog(log).some((e: any) => e.dir === "notification" && e.method === "$/cancel_request"));
    const cancel = readFakeLog(log).find((e: any) => e.dir === "notification" && e.method === "$/cancel_request");
    expect(cancel.params).toEqual({ requestId: 2 });
    client.dispose();
    await forceKillProcess(proc);
  }, 30_000);
});

describe("vibe login command surface", () => {
  function fakePi() {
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
        if (typeof a === "object") providers.push({ id: a.id, provider: a, config: a });
        else providers.push({ id: a, config: args[1] });
      },
      registerCommand: (name: string, def: any) => commands.push({ name, def }),
      registerEntryRenderer: () => {},
      appendEntry: (entryType: string, data: any) => appended.push({ entryType, data }),
    };
    return { pi, providers, commands, handlers, appended };
  }

  it("shows the sign-in URL bare in notify and widget, then clears the widget", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const { pi, commands } = fakePi();
    await extensionDefault(pi as any);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    const widgets: Array<{ key: string; lines: any }> = [];
    const ctx: any = {
      hasUI: true,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: (key: string, lines: any) => widgets.push({ key, lines }),
        onTerminalInput: () => () => {},
      },
    };
    await cmd.def.handler("", ctx);
    const joined = notes.map((n) => n.message).join("\n");
    expect(joined).toContain(SIGN_IN_URL);
    expect(joined.split("\n")).toContain(SIGN_IN_URL);
    expect(joined).toContain("workspace");
    expect(joined).toContain("Ctrl+C");
    expect(widgets.length).toBeGreaterThan(0);
    expect(widgets[0].key).toBe(LOGIN_WIDGET_KEY);
    expect(widgets[0].lines).toContain(SIGN_IN_URL);
    expect(widgets[widgets.length - 1].lines).toBeUndefined();
    expect(notes.some((n) => n.type === "info")).toBe(true);
    expect(joined).not.toContain(PREVIEW_HYPHEN);
    expect(joined).not.toContain(HOST_SECRET_HYPHEN.trim());
  }, 30_000);

  it("warns the user to run setup when the delegated method is missing", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("no-delegated");
    const { pi, commands } = fakePi();
    await extensionDefault(pi as any);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    const notes: Array<{ message: string; type: string }> = [];
    const ctx: any = {
      hasUI: true,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: () => {},
        onTerminalInput: () => () => {},
      },
    };
    await cmd.def.handler("", ctx);
    expect(notes.some((n) => n.message.includes("vibe --setup"))).toBe(true);
  }, 30_000);

  it("routes the login command to the vendor VIBE_HOME when no override is set", async () => {
    const savings = process.env.VIBE_HOME;
    const vendor = freshDir("t-vendor-route-");
    delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    process.env.VIBE_HOME = vendor;
    const fake = installFakeLogin("login-success");
    try {
      const { pi, commands } = fakePi();
      await extensionDefault(pi as any);
      const cmd = commands.find((c: any) => c.name === "vibe-login");
      expect(cmd).toBeDefined();
      const ctx: any = {
        hasUI: true,
        ui: {
          notify: () => {},
          setWidget: () => {},
          onTerminalInput: () => () => {},
        },
      };
      await cmd.def.handler("", ctx);
      const boot = readFakeLog(fake.log).find((row) => row.dir === "boot");
      expect(boot.vibeHome).toBe(realpathSync(vendor));
    } finally {
      if (savings === undefined) delete process.env.VIBE_HOME;
      else process.env.VIBE_HOME = savings;
    }
  }, 30_000);

  it("cancels on Ctrl-C with widget cleanup", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("cancel-complete");
    const { pi, commands } = fakePi();
    await extensionDefault(pi as any);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    const notes: Array<{ message: string; type: string }> = [];
    const widgets: Array<{ key: string; lines: any }> = [];
    let inputHandler: any = undefined;
    const ctx: any = {
      hasUI: true,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: (key: string, lines: any) => widgets.push({ key, lines }),
        onTerminalInput: (handler: any) => {
          inputHandler = handler;
          return () => {};
        },
      },
    };
    const cmdPromise: Promise<void> = cmd.def.handler("", ctx);
    await waitFor(() => readFakeLog(fake.log).some((e: any) => e.dir === "authenticate" && e.params?._meta?.action === "complete"));
    expect(typeof inputHandler).toBe("function");
    const handled = inputHandler("\x03");
    expect(handled).toEqual({ consume: true });
    await cmdPromise;
    expect(notes.some((n) => n.message.toLowerCase().includes("cancelled") || n.message.toLowerCase().includes("canceled"))).toBe(true);
    expect(widgets.length).toBeGreaterThan(0);
    expect(widgets[widgets.length - 1].lines).toBeUndefined();
    const entries = readFakeLog(fake.log);
    const cancels = entries.filter((e: any) => e.dir === "notification" && e.method === "$/cancel_request");
    expect(cancels.length).toBeGreaterThan(0);
    expect(cancels[0].params).toEqual({ requestId: 3 });
    expect(entries.some((e: any) => e.dir === "sigterm")).toBe(true);
  }, 30_000);

  it("cancels on Esc with widget cleanup", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("cancel-complete");
    const { pi, commands } = fakePi();
    await extensionDefault(pi as any);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    const notes: Array<{ message: string; type: string }> = [];
    const widgets: Array<{ key: string; lines: any }> = [];
    let inputHandler: any = undefined;
    const ctx: any = {
      hasUI: true,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: (key: string, lines: any) => widgets.push({ key, lines }),
        onTerminalInput: (handler: any) => {
          inputHandler = handler;
          return () => {};
        },
      },
    };
    const cmdPromise: Promise<void> = cmd.def.handler("", ctx);
    await waitFor(() => readFakeLog(fake.log).some((e: any) => e.dir === "authenticate" && e.params?._meta?.action === "complete"));
    expect(typeof inputHandler).toBe("function");
    const handled = inputHandler("\x1b");
    expect(handled).toEqual({ consume: true });
    await cmdPromise;
    expect(notes.some((n) => n.message.toLowerCase().includes("cancelled") || n.message.toLowerCase().includes("canceled"))).toBe(true);
    expect(widgets[widgets.length - 1].lines).toBeUndefined();
    const entries = readFakeLog(fake.log);
    expect(entries.some((e: any) => e.dir === "notification" && e.method === "$/cancel_request")).toBe(true);
  }, 30_000);

  it("runs the login command headlessly without ui notify", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const { pi, commands } = fakePi();
    await extensionDefault(pi as any);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    expect(cmd).toBeDefined();
    const logs: string[] = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    console.log = (...args: any[]) => logs.push(args.join(" "));
    console.warn = (...args: any[]) => logs.push(args.join(" "));
    console.error = (...args: any[]) => logs.push(args.join(" "));
    try {
      const ctx: any = { hasUI: false };
      await cmd.def.handler("", ctx);
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }
    const joined = logs.join("\n");
    expect(joined).toContain(SIGN_IN_URL);
    expect(joined).not.toContain(HOST_SECRET_HYPHEN.trim());
    expect(joined).not.toContain(PREVIEW_HYPHEN);
  }, 30_000);

  it("retires parked sessions after login", async () => {
    const { activeCliProcessCount, getCliProcess, retireAllCliProcesses } = await import("../src/cli-process.js");
    const { streamViaAcp } = await import("../src/provider.js");
    void retireAllCliProcesses;
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const model: any = { id: "mistral-large-4-0", provider: "mistral-vibe", api: "mistral-vibe", baseUrl: "pi-mistral-vibe-tether", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: true, contextWindow: 384000, maxTokens: 262144 };
    const context: any = { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }], tools: [] };
    const stream: any = streamViaAcp(model, context, { sessionId: "login-park", notify: () => {}, recordDisclosure: () => {} });
    const msg: any = await stream.result();
    expect(msg.stopReason).toBe("stop");
    expect(activeCliProcessCount()).toBeGreaterThan(0);
    expect(getCliProcess("login-park")).toBeDefined();
    const result: any = await runVibeLogin({});
    expect(result.status).toBe("completed");
    expect(activeCliProcessCount()).toBe(0);
    expect(getCliProcess("login-park")).toBeUndefined();
  }, 30_000);

  it("warns when tenant route persistence fails without account readout", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("tenant-persist-failed");
    const { pi, commands } = fakePi();
    await extensionDefault(pi as any);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    const ctx: any = {
      hasUI: true,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: () => {},
        onTerminalInput: () => () => {},
      },
    };
    await cmd.def.handler("", ctx);
    const entries = readFakeLog(fake.log);
    expect(entries.filter((row) => row.dir === "_account/read")).toHaveLength(0);
    expect(entries.filter((row) => row.dir === "_identity/read")).toHaveLength(0);
    const warnings = notes.filter((n) => n.type === "warning");
    expect(warnings.length).toBeGreaterThan(0);
    const joined = warnings.map((n) => n.message).join("\n").toLowerCase();
    expect(joined).toMatch(/persist|route/);
    expect(joined).toMatch(/account/);
    expect(joined).toMatch(/skip|not read|not confirm|did not read|was not read|saved/);
  }, 30_000);

  it("reports saved sign-in when readout after save is cancelled", async () => {
    const { activeCliProcessCount } = await import("../src/cli-process.js");
    const { streamViaAcp } = await import("../src/provider.js");
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const model: any = { id: "mistral-large-4-0", provider: "mistral-vibe", api: "mistral-vibe", baseUrl: "pi-mistral-vibe-tether", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: true, contextWindow: 384000, maxTokens: 262144 };
    const context: any = { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }], tools: [] };
    const stream: any = streamViaAcp(model, context, { sessionId: "pre-login-command", notify: () => {}, recordDisclosure: () => {} });
    expect((await stream.result()).stopReason).toBe("stop");
    expect(activeCliProcessCount()).toBe(1);
    const fake = installFakeLogin("account-hang");
    const { pi, commands } = fakePi();
    await extensionDefault(pi as any);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    const widgets: Array<{ key: string; lines: any }> = [];
    let inputHandler: any = undefined;
    let disposed = false;
    const ctx: any = {
      hasUI: true,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: (key: string, lines: any) => widgets.push({ key, lines }),
        onTerminalInput: (handler: any) => {
          inputHandler = handler;
          return () => {
            disposed = true;
          };
        },
      },
    };
    const cmdPromise: Promise<void> = cmd.def.handler("", ctx);
    await waitFor(() => readFakeLog(fake.log).some((row) => row.dir === "_account/read"));
    expect(typeof inputHandler).toBe("function");
    const handled = inputHandler("\x03");
    expect(handled).toEqual({ consume: true });
    await cmdPromise;
    expect(activeCliProcessCount()).toBe(0);
    expect(widgets.length).toBeGreaterThan(0);
    expect(widgets[widgets.length - 1].lines).toBeUndefined();
    expect(disposed).toBe(true);
    const warnings = notes.filter((n) => n.type === "warning").map((n) => n.message);
    expect(warnings.length).toBeGreaterThan(0);
    const joined = warnings.join("\n").toLowerCase();
    expect(joined).toMatch(/saved/);
    expect(warnings).not.toContain("pi-mistral-vibe-tether: Mistral Vibe sign-in was cancelled.");
  }, 30_000);
});

describe("looping VIBE_HOME symlink", () => {
  function setLoopingVibeHome(): () => void {
    const savedVendor = process.env.VIBE_HOME;
    const savedSource = process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    const savedData = process.env.PI_MISTRAL_VIBE_TETHER_DATA_DIR;
    const loopRoot = freshDir("t-vibe-loop-");
    const a = join(loopRoot, "a");
    const b = join(loopRoot, "b");
    symlinkSync(b, a);
    symlinkSync(a, b);
    delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
    process.env.VIBE_HOME = a;
    process.env.PI_MISTRAL_VIBE_TETHER_DATA_DIR = freshDir("t-loop-data-");
    return () => {
      if (savedVendor === undefined) delete process.env.VIBE_HOME;
      else process.env.VIBE_HOME = savedVendor;
      if (savedSource === undefined) delete process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME;
      else process.env.PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME = savedSource;
      if (savedData === undefined) delete process.env.PI_MISTRAL_VIBE_TETHER_DATA_DIR;
      else process.env.PI_MISTRAL_VIBE_TETHER_DATA_DIR = savedData;
    };
  }

  function fakePiLoop() {
    const providers: any[] = [];
    const commands: any[] = [];
    const pi: any = {
      on: () => {},
      registerProvider: (...args: any[]) => {
        const a = args[0];
        if (typeof a === "object") providers.push({ id: a.id, provider: a, config: a });
        else providers.push({ id: a, config: args[1] });
      },
      registerCommand: (name: string, def: any) => commands.push({ name, def }),
      registerEntryRenderer: () => {},
      appendEntry: () => {},
    };
    return { pi, providers, commands };
  }

  it("loads with no stored models, getModels returns empty, and still registers vibe-login when VIBE_HOME is a symlink loop", () => {
    const restore = setLoopingVibeHome();
    try {
      const { pi, providers, commands } = fakePiLoop();
      expect(() => extensionDefault(pi as any)).not.toThrow();
      const provider = providers.find((entry: any) => entry.id === "mistral-vibe");
      expect(provider).toBeDefined();
      expect(provider.config.getModels()).toEqual([]);
      expect(commands.some((entry: any) => entry.name === "vibe-login")).toBe(true);
    } finally {
      restore();
    }
  }, 30_000);

  it("rejects runVibeLogin when VIBE_HOME is a symlink loop", async () => {
    const restore = setLoopingVibeHome();
    try {
      await expect(runVibeLogin()).rejects.toThrow(/symlink loop/i);
    } finally {
      restore();
    }
  }, 30_000);

  it("notifies symlink loop from the vibe-login command and spawns no child", async () => {
    const { activeCliProcessCount } = await import("../src/cli-process.js");
    const restore = setLoopingVibeHome();
    try {
      const fake = installFakeLogin("login-success");
      const { pi, commands } = fakePiLoop();
      expect(() => extensionDefault(pi as any)).not.toThrow();
      const cmd = commands.find((entry: any) => entry.name === "vibe-login");
      expect(cmd).toBeDefined();
      const notes: Array<{ message: string; type: string }> = [];
      const ctx: any = {
        hasUI: true,
        ui: {
          notify: (message: string, type: string) => notes.push({ message, type }),
          setWidget: () => {},
          onTerminalInput: () => () => {},
        },
      };
      await cmd.def.handler("", ctx);
      expect(notes.some((n) => n.type === "error" && /symlink loop/i.test(n.message))).toBe(true);
      expect(readFakeLog(fake.log).some((row: any) => row.dir === "boot" || row.dir === "initialize")).toBe(false);
      expect(activeCliProcessCount()).toBe(0);
    } finally {
      restore();
    }
  }, 30_000);
});

// Helpers for Option B login and status refresh tests: Pi model rows and
// a fake vibe-app-server answering setup/status and config/read.
const PROVIDER_ID = "mistral-vibe";

function piModelFor(id: string, opts: { name?: string; supportsImages?: boolean; contextWindow?: number; maxTokens?: number; effortLevels?: readonly string[] } = {}): Record<string, unknown> {
  const effort = opts.effortLevels ?? ["low", "medium", "high"];
  const map: Record<string, string | null> = { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
  for (const level of effort) map[level] = level;
  return {
    id,
    name: opts.name ?? id,
    api: "mistral-vibe",
    provider: PROVIDER_ID,
    baseUrl: "pi-mistral-vibe-tether",
    reasoning: effort.length > 0,
    thinkingLevelMap: map,
    input: opts.supportsImages === false ? ["text"] : ["text", "image"],
    contextWindow: opts.contextWindow ?? 384_000,
    maxTokens: opts.maxTokens ?? 262_144,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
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

function appServerScriptLog(opts: { logPath: string; signedIn: boolean; models: unknown[] }): string {
  const apiBase = "https://api.mistral.ai/v1";
  const identity = { id: "acct-default", workspace: { id: "ws-default", name: "Workspace ws-default" }, organization: { id: "org-default", name: "Organization org-default" } };
  return "#!/usr/bin/env node\n"
    + "const fs = require(\"node:fs\");\n"
    + "const { createInterface } = require(\"node:readline\");\n"
    + "const logPath = " + JSON.stringify(opts.logPath) + ";\n"
    + "const signedIn = " + (opts.signedIn ? "true" : "false") + ";\n"
    + "const apiBase = " + JSON.stringify(apiBase) + ";\n"
    + "const identity = " + JSON.stringify(identity) + ";\n"
    + "const models = " + JSON.stringify(opts.models) + ";\n"
    + "function log(entry){ try{ fs.appendFileSync(logPath, JSON.stringify(entry)+\"\\n\"); }catch{} }\n"
    + "function send(obj){ log({dir:\"out\", msg:obj}); try{ process.stdout.write(JSON.stringify(obj)+\"\\n\"); }catch{} }\n"
    + "const rl = createInterface({ input: process.stdin });\n"
    + "rl.on(\"line\", (line)=>{\n"
    + "  let msg; try{ msg=JSON.parse(line);}catch{ return; }\n"
    + "  log({dir:\"in\", msg});\n"
    + "  if(!msg.method) return;\n"
    + "  if(msg.id===undefined||msg.id===null) return;\n"
    + "  const id=msg.id;\n"
    + "  if(msg.method===\"initialize\"){ send({jsonrpc:\"2.0\", id, result:{ protocolVersion:1, capabilities:{}, serverInfo:{name:\"vibe-app-server\", version:\"3.1.5\"} }}); }\n"
    + "  else if(msg.method===\"setup/status\"){ if(signedIn) send({jsonrpc:\"2.0\", id, result:{ provider:{name:\"mistral\", apiBase}, hasApiKey:true, activeCredentialSource:\"env\", mistralActiveCredentialSource:\"env\" }}); else send({jsonrpc:\"2.0\", id, result:{ provider:{name:\"mistral\", apiBase}, hasApiKey:false, activeCredentialSource:null, mistralActiveCredentialSource:null }}); }\n"
    + "  else if(msg.method===\"session/start\"){ send({jsonrpc:\"2.0\", id, result:{ state:{ session:{ id:\"sess-default\" } } }}); }\n"
    + "  else if(msg.method===\"identity/read\"){ send({jsonrpc:\"2.0\", id, result:{ identity }}); }\n"
    + "  else if(msg.method===\"config/read\"){ send({jsonrpc:\"2.0\", id, result:{ config: { models } }}); }\n"
    + "  else { send({jsonrpc:\"2.0\", id, error:{code:-32601, message:\"unsupported \"+msg.method}}); }\n"
    + "});\n"
    + "process.on(\"SIGTERM\", ()=>process.exit(0));\n";
}
function loginDefaultEtag(): string {
  return serializeVibeScope({ endpoint: "https://api.mistral.ai/v1", accountId: "acct-default", workspaceId: "ws-default", organizationId: "org-default" });
}

function installFakeAppServer(script: string): string {
  const dir = freshDir("t-fake-app-");
  const bin = join(dir, "vibe-app-server");
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  process.env["PI_MISTRAL_VIBE_TETHER_APP_SERVER"] = bin;
  return bin;
}

function fakePiOptionB() {
  const providers: any[] = [];
  const commands: any[] = [];
  const pi: any = {
    on: () => {},
    registerProvider: (...args: any[]) => {
      const a = args[0];
      if (typeof a === "object") providers.push({ id: a.id, provider: a, config: a });
      else providers.push({ id: a, config: args[1] });
    },
    registerCommand: (name: string, def: any) => commands.push({ name, def }),
    registerEntryRenderer: () => {},
    appendEntry: () => {},
  };
  return { pi, providers, commands };
}

async function wireModels(providers: any[]) {
  const store = new InMemoryModelsStore();
  await store.write(PROVIDER_ID, {
    models: [
      piModelFor("deepseek-v4-1-flash-1017", { name: "DeepSeek V4.1 Flash", effortLevels: ["off", "low", "high", "max"] }),
      piModelFor("mistral-large-4-0", { name: "Mistral Large 4.0", effortLevels: ["low", "medium", "high"] }),
    ] as any,
    checkedAt: Date.now(),
    etag: loginDefaultEtag(),
  });
  const models = createModels({ modelsStore: store });
  const provider = providers[0].provider;
  models.setProvider(provider);
  await models.refresh({ allowNetwork: false });
  return { store, models, provider };
}

describe("vibe login catalog refresh", () => {
  it("successful login forces a refresh that replaces the model store, shrinking on workspace switch", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const dir = freshDir("t-login-app-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    installFakeAppServer(appServerScriptLog({
      logPath,
      signedIn: true,
      models: [appModel("mistral-large-4-0", "Mistral Large 4.0", { thinkingLevels: ["low", "medium", "high"] })],
    }));
    const { pi, providers, commands } = fakePiOptionB();
    await extensionDefault(pi as any);
    const { store, models, provider } = await wireModels(providers);
    expect(provider.getModels().map((m: any) => m.id)).toContain("deepseek-v4-1-flash-1017");
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    const ctx: any = {
      hasUI: true,
      modelRegistry: models,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: () => {},
        onTerminalInput: () => () => {},
      },
    };
    const calls: any[] = [];
    const origRefresh = models.refresh.bind(models);
    (models as any).refresh = async (opts: any) => {
      calls.push(opts);
      return origRefresh(opts);
    };
    await cmd.def.handler("", ctx);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]).toMatchObject({ providers: ["mistral-vibe"], allowNetwork: true, force: true });
    expect(calls[0].signal).toBeDefined();
    expect(provider.getModels().map((m: any) => m.id)).toEqual(["mistral-large-4-0"]);
    expect(vibeCatalog().map((s) => s.id)).toEqual(["mistral-large-4-0"]);
    const stored = await store.read(PROVIDER_ID);
    expect((stored?.models ?? []).map((m: any) => m.id)).toEqual(["mistral-large-4-0"]);
  }, 30_000);

  it("failed refresh after login clears stored models and warns", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("login-success");
    const dir = freshDir("t-login-app-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    installFakeAppServer(appServerScriptLog({ logPath, signedIn: false, models: [] }));
    const { pi, providers, commands } = fakePiOptionB();
    await extensionDefault(pi as any);
    const { store, models, provider } = await wireModels(providers);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    const ctx: any = {
      hasUI: true,
      modelRegistry: models,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: () => {},
        onTerminalInput: () => () => {},
      },
    };
    await cmd.def.handler("", ctx);
    expect(provider.getModels()).toEqual([]);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
    expect(notes.some((n) => n.type === "warning" && /catalog refresh failed/i.test(n.message))).toBe(true);
    expect(notes.some((n) => /No Mistral Vibe models are currently available/i.test(n.message))).toBe(true);
  }, 30_000);

  it("fallback leaves the model store untouched", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    installFakeLogin("no-delegated");
    const { pi, providers, commands } = fakePiOptionB();
    await extensionDefault(pi as any);
    const { store, models } = await wireModels(providers);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    expect(cmd).toBeDefined();
    const ctx: any = {
      hasUI: true,
      modelRegistry: models,
      ui: {
        notify: () => {},
        setWidget: () => {},
        onTerminalInput: () => () => {},
      },
    };
    await cmd.def.handler("", ctx);
    const stored = await store.read(PROVIDER_ID);
    expect([...(stored?.models ?? []).map((m: any) => m.id)].sort()).toEqual(["deepseek-v4-1-flash-1017", "mistral-large-4-0"].sort());
  }, 30_000);

  it("pre-persist cancellation leaves the model store untouched", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const fake = installFakeLogin("cancel-complete");
    const { pi, providers, commands } = fakePiOptionB();
    await extensionDefault(pi as any);
    const { store, models } = await wireModels(providers);
    const cmd = commands.find((c: any) => c.name === "vibe-login");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    let inputHandler: any;
    const ctx: any = {
      hasUI: true,
      modelRegistry: models,
      ui: {
        notify: (message: string, type: string) => notes.push({ message, type }),
        setWidget: () => {},
        onTerminalInput: (handler: any) => {
          inputHandler = handler;
          return () => {};
        },
      },
    };
    const cmdPromise: Promise<void> = cmd.def.handler("", ctx);
    await waitFor(() => readFakeLog(fake.log).some((e: any) => e.dir === "authenticate" && e.params?._meta?.action === "complete"));
    inputHandler("\x03");
    await cmdPromise;
    const stored = await store.read(PROVIDER_ID);
    expect([...(stored?.models ?? []).map((m: any) => m.id)].sort()).toEqual(["deepseek-v4-1-flash-1017", "mistral-large-4-0"].sort());
  }, 30_000);
});

describe("vibe status signed-out and refresh", () => {
  it("not signed in notifies to run vibe-login and notes no models are available when the catalog is empty", async () => {
    const { pi, commands } = fakePiOptionB();
    await extensionDefault(pi as any);
    const cmd = commands.find((c: any) => c.name === "vibe-status");
    expect(cmd).toBeDefined();
    expect(vibeCatalog()).toEqual([]);
    const notes: Array<{ message: string; type: string }> = [];
    const ctx: any = {
      hasUI: true,
      ui: { notify: (message: string, type: string) => notes.push({ message, type }) },
    };
    await cmd.def.handler("", ctx);
    expect(notes.some((n) => /Mistral Vibe is not signed in/i.test(n.message) && /Run \/vibe-login to sign in/i.test(n.message))).toBe(true);
    expect(notes.some((n) => /No Mistral Vibe models are available until you sign in/i.test(n.message))).toBe(true);
  }, 30_000);

  it("status refresh forces a refresh that updates the model store", async () => {
    writeHostLogin(HOST_SECRET_HYPHEN);
    const dir = freshDir("t-status-app-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    installFakeAppServer(appServerScriptLog({
      logPath,
      signedIn: true,
      models: [
        appModel("deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash", { thinkingLevels: ["none", "low", "high", "max"] }),
        appModel("mistral-large-4-0", "Mistral Large 4.0", { thinkingLevels: ["low", "medium", "high"] }),
      ],
    }));
    const { pi, providers, commands } = fakePiOptionB();
    await extensionDefault(pi as any);
    const { store, models, provider } = await wireModels(providers);
    const cmd = commands.find((c: any) => c.name === "vibe-status");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    const ctx: any = {
      hasUI: true,
      modelRegistry: models,
      ui: { notify: (message: string, type: string) => notes.push({ message, type }) },
    };
    const calls: any[] = [];
    const origRefresh = models.refresh.bind(models);
    (models as any).refresh = async (opts: any) => {
      calls.push(opts);
      return origRefresh(opts);
    };
    await cmd.def.handler("refresh", ctx);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]).toMatchObject({ providers: ["mistral-vibe"], allowNetwork: true, force: true });
    expect(provider.getModels().map((m: any) => m.id)).toContain("deepseek-v4-1-flash-1017");
    const stored = await store.read(PROVIDER_ID);
    expect((stored?.models ?? []).map((m: any) => m.id)).toContain("deepseek-v4-1-flash-1017");
    expect(notes.some((n) => /catalog refreshed/i.test(n.message))).toBe(true);
  }, 30_000);

  it("status refresh reports signed-out cleanly and clears the store", async () => {
    const dir = freshDir("t-status-app-");
    const logPath = join(dir, "frames.jsonl");
    writeFileSync(logPath, "");
    installFakeAppServer(appServerScriptLog({ logPath, signedIn: false, models: [] }));
    const { pi, providers, commands } = fakePiOptionB();
    await extensionDefault(pi as any);
    const { store, models } = await wireModels(providers);
    const cmd = commands.find((c: any) => c.name === "vibe-status");
    expect(cmd).toBeDefined();
    const notes: Array<{ message: string; type: string }> = [];
    const ctx: any = {
      hasUI: true,
      modelRegistry: models,
      ui: { notify: (message: string, type: string) => notes.push({ message, type }) },
    };
    await cmd.def.handler("refresh", ctx);
    expect(await store.read(PROVIDER_ID)).toBeUndefined();
    expect(notes.some((n) => /catalog refresh failed/i.test(n.message))).toBe(true);
  }, 30_000);
});
