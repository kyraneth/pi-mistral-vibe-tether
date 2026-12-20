/**
 * Qualification tests for official Mistral Vibe 3.2.0 protocol changes:
 * 1. PromptResponse.usage changed from session-cumulative to per-turn delta
 *    while usage_update._meta remains session-cumulative.
 * 2. UsageLimitError shares ACP error code -31001 (RATE_LIMITED) with
 *    data.reason === "usage_limit" and must remain non-retryable quota_limit.
 * 3. /usage was added as a built-in ACP slash command and must be wrapped.
 * 4. configOptions thinking category changed from "thinking" to "thought_level"
 *    and model options include _meta.thinking_levels.
 */
import { quoteVibeInvocations } from "../src/vibe-invocations.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpRpcError } from "../src/acp-client.js";
import {
  RATE_LIMITED,
  classifyVibeError,
  formatVibeError,
} from "../src/errors.js";
import {
} from "../src/pi-context.js";
import {
  modelsFromConfigOptions,
  setVibeCatalog,
  thinkingLevelsFromConfigOptions,
  type VibeModelSpec,
} from "../src/catalog.js";
import {
  CUMULATIVE_USAGE_VERSIONS,
  PER_TURN_USAGE_VERSIONS,
  classifyPromptUsageFormat,
  promptUsageIsPerTurnDelta,
  retireAllCliProcesses,
} from "../src/cli-process.js";
import { streamViaAcp } from "../src/provider.js";
import { cleanupRuntimeDir, resetRuntimeDirForTests } from "../src/runtime-dir.js";
import { resetDisclosuresForTests, type DisclosureRecord } from "../src/degradations.js";
import { resetLoginFaultForTests } from "../src/login.js";
import { cliStatusLine, resetStatusForTests } from "../src/cli-status.js";
import { setActiveCatalogScope } from "../src/model-discovery.js";
import { stopHandoffBroker } from "../src/handoff-broker.js";

const MODEL_SPEC: VibeModelSpec = {
  id: "mistral-large-4-0",
  name: "Mistral Large 4",
  rawContextWindow: 1_048_576,
  vibeAutoCompactThreshold: 400_000,
  contextWindow: 384_000,
  maxTokens: 262_144,
  supportsImages: true,
  effortLevels: ["low", "medium", "high"],
  effortLevelsKnown: true,
  cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0.07 },
  costKnown: true,
};

const PI_MODEL: any = {
  id: MODEL_SPEC.id,
  name: MODEL_SPEC.name,
  provider: "mistral-vibe",
  api: "mistral-vibe",
  baseUrl: "pi-mistral-vibe-tether",
  reasoning: true,
  input: ["text", "image"],
  cost: MODEL_SPEC.cost,
  costKnown: true,
  costBasis: "list-price-estimate",
  contextWindow: MODEL_SPEC.contextWindow,
  maxTokens: MODEL_SPEC.maxTokens,
};

const temps: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/**
 * Fake vibe-acp executable that simulates 3.2.0 (per-turn delta PromptResponse.usage)
 * or 3.1.5 (session-cumulative PromptResponse.usage), with optional tool handoff.
 */
function writeFakeAcp(dir: string, options: {
  agentVersion: string;
  usageMode: "delta" | "cumulative";
  turns: Array<{
    text: string;
    usageUpdateBeforeTool?: { promptTokens: number; completionTokens: number; cachedTokens: number };
    toolCall?: { name: string; args: Record<string, unknown> };
    compactionAfterTool?: boolean;
    promptUsage: { inputTokens: number; outputTokens: number; cachedReadTokens?: number | null };
  }>;
}): string {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "vibe-acp");
  const configPath = join(dir, "fake-acp-config.json");
  writeFileSync(configPath, JSON.stringify(options), "utf8");

  const code = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const { spawn } = require("node:child_process");

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, "utf8"));
let turnIndex = 0;
let mcpServer = null;
let sessionId = "acp-320-test-session";

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + "\\n");
}

function callMcpTool(server, toolName, toolArgs) {
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args || [], {
      env: { ...process.env, ...Object.fromEntries((server.env || []).map(e => [e.name, e.value])) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf("\\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: toolName, arguments: toolArgs } }) + "\\n");
        } else if (msg.id === 2) {
          child.kill();
          resolve(msg.result);
        }
      }
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fake-vibe", version: cfg.agentVersion } },
    }) + "\\n");
  });
}

const configOptions = [
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }] },
  { id: "agent", name: "Agent", category: "agent", type: "select", currentValue: "pi", options: [{ value: "pi", name: "Pi" }] },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "mistral-large-4-0",
    options: [{ value: "mistral-large-4-0", name: "Mistral Large 4", _meta: { thinking_levels: ["low", "medium", "high"] } }],
  },
  {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
        agentInfo: { name: "@mistralai/mistral-vibe", title: "Mistral Vibe", version: cfg.agentVersion },
      },
    });
  } else if (req.method === "session/new") {
    mcpServer = (req.params?.mcpServers || [])[0] || null;
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId, configOptions } });
  } else if (req.method === "_identity/read") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { identity: { id: "acct-320", workspace: { id: "ws-320" }, organization: { id: "org-320" } } },
    });
  } else if (req.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/set_config_option") {
    for (const opt of configOptions) {
      if (opt.id === req.params?.configId) opt.currentValue = req.params.value;
    }
    send({ jsonrpc: "2.0", id: req.id, result: { configOptions } });
  } else if (req.method === "session/prompt") {
    const turn = cfg.turns[turnIndex++] || { text: "fallback", promptUsage: { inputTokens: 10, outputTokens: 5 } };
    if (turn.usageUpdateBeforeTool) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: 500,
            size: 384000,
            _meta: turn.usageUpdateBeforeTool,
          },
        },
      });
    }
    if (turn.toolCall && mcpServer) {
      await callMcpTool(mcpServer, turn.toolCall.name, turn.toolCall.args);
    }
    if (turn.compactionAfterTool) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "compact-1", title: "Compacting context", _meta: { checkpoint_kind: "compaction" } },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: turn.text },
        },
      },
    });
    // Intentionally omit trailing usage_update to reproduce the unawaited
    // session.spawn(send()) race in vibe-acp where PromptResponse arrives first.
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        stopReason: "end_turn",
        usage: turn.promptUsage,
      },
    });
  } else {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`;
  writeFileSync(scriptPath, code, "utf8");
  chmodSync(scriptPath, 0o755);
  return binDir;
}

afterEach(async () => {
  await retireAllCliProcesses("test_cleanup");
  await stopHandoffBroker();
  cleanupRuntimeDir();
  resetRuntimeDirForTests();
  resetDisclosuresForTests();
  resetLoginFaultForTests();
  resetStatusForTests();
  setActiveCatalogScope(undefined);
  setVibeCatalog([]);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("Mistral Vibe 3.2.0 compatibility", () => {
  it("classifies 3.2.0 UsageLimitError (ACP code -31001 with data.reason=usage_limit) as non-retryable quota_limit", () => {
    const err = new AcpRpcError(
      "You're out of Vibe allowance. It resets on January 1, 2027.",
      {
        code: RATE_LIMITED,
        method: "session/prompt",
        data: {
          provider: "mistral",
          model: "mistral-large-4-0",
          reason: "usage_limit",
          resetAt: "2027-01-01T00:00:00+00:00",
        },
      },
    );
    const classified = classifyVibeError(err);
    expect(classified.kind).toBe("quota_limit");
    expect(classified.retryable).toBe(false);
    expect(classified.code).toBe(RATE_LIMITED);
    expect(classified.message).toContain("January 1, 2027");
    expect(classified.message).toContain("/vibe-status");
    expect(formatVibeError(err)).toContain("Vibe allowance");

    // Positive control: genuine -31001 rate limit without usage_limit reason stays retryable rate_limit.
    const rateErr = new AcpRpcError(
      "Rate limit exceeded for mistral (model: mistral-large-4-0).",
      {
        code: RATE_LIMITED,
        method: "session/prompt",
        data: { provider: "mistral", model: "mistral-large-4-0" },
      },
    );
    const rateClassified = classifyVibeError(rateErr);
    expect(rateClassified.kind).toBe("rate_limit");
    expect(rateClassified.retryable).toBe(true);
  });

  it("quotes a leading /usage once Vibe 3.2.0 advertises it", () => {
    const names = new Set(["usage", "compact"]);
    expect(quoteVibeInvocations(["/usage"], names).texts).toEqual(["`/usage`"]);
    expect(quoteVibeInvocations(["  /USAGE of this function"], names).texts).toEqual(["  `/USAGE` of this function"]);
    // Positive control: a longer word is not the command.
    expect(quoteVibeInvocations(["/usages"], names).quoted.total).toBe(0);
  });

  it("parses 3.2.0 configOptions with category thought_level and model _meta.thinking_levels", () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        currentValue: "mistral-large-4-0",
        options: [
          {
            value: "mistral-large-4-0",
            name: "Mistral Large 4",
            _meta: { thinking_levels: ["low", "medium", "high"] },
          },
        ],
      },
      {
        id: "thinking",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
    expect(thinkingLevelsFromConfigOptions(configOptions)).toEqual(["low", "medium", "high"]);
    const specs = modelsFromConfigOptions(configOptions, [MODEL_SPEC]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.effortLevels).toEqual(["low", "medium", "high"]);
    expect(specs[0]!.effortLevelsKnown).toBe(true);
  });

  it.each(["3.2.0", "3.2.4", "3.2.7"])("reports exact per-turn usage on parked sessions when Vibe %s returns per-turn delta PromptResponse.usage", async (agentVersion) => {
    const dir = makeTempDir("vibe-320-usage-");
    const sourceHome = join(dir, "source-vibe");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(join(sourceHome, ".env"), "MISTRAL_API_KEY=placeholder\n", "utf8");

    const binDir = writeFakeAcp(dir, {
      agentVersion,
      usageMode: "delta",
      turns: [
        {
          text: "turn-one-ok",
          promptUsage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 300 },
        },
        {
          // Smaller than Turn 1's cumulative (1000/200) — per-turn delta in 3.2.0!
          text: "turn-two-ok",
          promptUsage: { inputTokens: 800, outputTokens: 150, cachedReadTokens: 600 },
        },
      ],
    });

    setEnv("PI_MISTRAL_VIBE_TETHER_CLI", join(binDir, "vibe-acp"));
    setEnv("PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME", sourceHome);
    setVibeCatalog([MODEL_SPEC]);
    const scope = {
      endpoint: "https://api.mistral.ai/v1",
      accountId: "acct-320",
      workspaceId: "ws-320",
      organizationId: "org-320",
    };
    setActiveCatalogScope(scope);

    const sessionId = "pi-sess-320-parked";
    const s1 = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Be concise.",
        messages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m1 = await s1.result();
    expect(m1.stopReason, m1.errorMessage).toBe("stop");
    expect(m1.usage.input).toBe(700);
    expect(m1.usage.cacheRead).toBe(300);
    expect(m1.usage.output).toBe(200);

    // Turn 2 reuses the parked 3.2.0 child.
    const s2 = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Be concise.",
        messages: [
          { role: "user", content: "Turn 1", timestamp: Date.now() },
          m1,
          { role: "user", content: "Turn 2", timestamp: Date.now() },
        ],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m2 = await s2.result();
    expect(m2.stopReason).toBe("stop");
    expect(m2.usage.input).toBe(200);
    expect(m2.usage.cacheRead).toBe(600);
    expect(m2.usage.output).toBe(150);
    expect((m2.usage as any).transport.versionVerified).toBe(true);
    expect((m1.usage as any).transport.versionVerified).toBe(true);
  });

  it.each(["3.2.0", "3.2.4", "3.2.7"])("reports exact episode usage across a tool handoff on a parked %s session", async (agentVersion) => {
    const dir = makeTempDir("vibe-320-handoff-");
    const sourceHome = join(dir, "source-vibe");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(join(sourceHome, ".env"), "MISTRAL_API_KEY=placeholder\n", "utf8");

    const binDir = writeFakeAcp(dir, {
      agentVersion,
      usageMode: "delta",
      turns: [
        {
          text: "turn-one-ok",
          promptUsage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400 },
        },
        {
          // Turn 2: Episode 1 emits cumulative usage_update (1500/260/700 -> delta 500 total input, 300 cache, 200 fresh, 60 output).
          // Episode 2 completes Turn 2 with whole-turn delta (1100/130/900 -> cumulative 2100/330/1300 -> Episode 2 delta: 600 total input, 600 cache, 0 fresh, 70 output).
          text: "turn-two-after-tool",
          usageUpdateBeforeTool: { promptTokens: 1500, completionTokens: 260, cachedTokens: 700 },
          toolCall: { name: "echo_tool", args: { value: "hi" } },
          promptUsage: { inputTokens: 1100, outputTokens: 130, cachedReadTokens: 900 },
        },
      ],
    });

    setEnv("PI_MISTRAL_VIBE_TETHER_CLI", join(binDir, "vibe-acp"));
    setEnv("PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME", sourceHome);
    setVibeCatalog([MODEL_SPEC]);
    const scope = {
      endpoint: "https://api.mistral.ai/v1",
      accountId: "acct-320",
      workspaceId: "ws-320",
      organizationId: "org-320",
    };
    setActiveCatalogScope(scope);

    const tools = [{ name: "echo_tool", description: "Echo", parameters: { type: "object", properties: { value: { type: "string" } } } }];
    const sessionId = "pi-sess-320-handoff";

    const s1 = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m1 = await s1.result();
    expect(m1.stopReason).toBe("stop");
    expect(m1.usage.input).toBe(600);
    expect(m1.usage.cacheRead).toBe(400);
    expect(m1.usage.output).toBe(200);

    const s2a = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [
          { role: "user", content: "Turn 1", timestamp: Date.now() },
          m1,
          { role: "user", content: "Run echo_tool", timestamp: Date.now() },
        ],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m2a = await s2a.result();
    expect(m2a.stopReason).toBe("toolUse");
    expect(m2a.usage.input).toBe(200);
    expect(m2a.usage.cacheRead).toBe(300);
    expect(m2a.usage.output).toBe(60);

    const toolCall = m2a.content.find((b: any) => b.type === "toolCall") as any;
    const s2b = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [
          { role: "user", content: "Turn 1", timestamp: Date.now() },
          m1,
          { role: "user", content: "Run echo_tool", timestamp: Date.now() },
          m2a,
          {
            role: "toolResult",
            toolCallId: toolCall.id,
            toolName: "echo_tool",
            content: [{ type: "text", text: "hi" }],
            isError: false,
            timestamp: Date.now(),
          },
        ],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m2b = await s2b.result();
    expect(m2b.stopReason).toBe("stop");
    expect(m2b.usage.input).toBe(0);
    expect(m2b.usage.cacheRead).toBe(600);
    expect(m2b.usage.output).toBe(70);
  });

  it.each(["3.2.0", "3.2.4", "3.2.7"])("charges only the second episode when Vibe compaction stops a %s turn after a tool handoff", async (agentVersion) => {
    const dir = makeTempDir("vibe-320-handoff-compact-");
    const sourceHome = join(dir, "source-vibe");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(join(sourceHome, ".env"), "MISTRAL_API_KEY=placeholder\n", "utf8");

    const binDir = writeFakeAcp(dir, {
      agentVersion,
      usageMode: "delta",
      turns: [
        {
          text: "turn-one-ok",
          promptUsage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400 },
        },
        {
          // Turn 2: Episode 1 emits cumulative usage_update (1500/260/700 -> delta 500 total input, 300 cache, 200 fresh, 60 output).
          // Episode 2 completes Turn 2 with whole-turn delta (1100/130/900 -> cumulative 2100/330/1300 -> Episode 2 delta: 600 total input, 600 cache, 0 fresh, 70 output).
          text: "turn-two-after-tool",
          usageUpdateBeforeTool: { promptTokens: 1500, completionTokens: 260, cachedTokens: 700 },
          toolCall: { name: "echo_tool", args: { value: "hi" } },
          compactionAfterTool: true,
          promptUsage: { inputTokens: 1100, outputTokens: 130, cachedReadTokens: 900 },
        },
      ],
    });

    setEnv("PI_MISTRAL_VIBE_TETHER_CLI", join(binDir, "vibe-acp"));
    setEnv("PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME", sourceHome);
    setVibeCatalog([MODEL_SPEC]);
    const scope = {
      endpoint: "https://api.mistral.ai/v1",
      accountId: "acct-320",
      workspaceId: "ws-320",
      organizationId: "org-320",
    };
    setActiveCatalogScope(scope);

    const tools = [{ name: "echo_tool", description: "Echo", parameters: { type: "object", properties: { value: { type: "string" } } } }];
    const sessionId = "pi-sess-320-handoff-compact";

    const s1 = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m1 = await s1.result();
    expect(m1.stopReason).toBe("stop");
    expect(m1.usage.input).toBe(600);
    expect(m1.usage.cacheRead).toBe(400);
    expect(m1.usage.output).toBe(200);

    const s2a = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [
          { role: "user", content: "Turn 1", timestamp: Date.now() },
          m1,
          { role: "user", content: "Run echo_tool", timestamp: Date.now() },
        ],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m2a = await s2a.result();
    expect(m2a.stopReason).toBe("toolUse");
    expect(m2a.usage.input).toBe(200);
    expect(m2a.usage.cacheRead).toBe(300);
    expect(m2a.usage.output).toBe(60);

    const toolCall = m2a.content.find((b: any) => b.type === "toolCall") as any;
    const s2b = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [
          { role: "user", content: "Turn 1", timestamp: Date.now() },
          m1,
          { role: "user", content: "Run echo_tool", timestamp: Date.now() },
          m2a,
          {
            role: "toolResult",
            toolCallId: toolCall.id,
            toolName: "echo_tool",
            content: [{ type: "text", text: "hi" }],
            isError: false,
            timestamp: Date.now(),
          },
        ],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m2b = await s2b.result();
    // Vibe compacted after the tool result: the tether stops the turn as an
    // overflow, and the kept terminal usage is still lifted against the
    // prompt-start watermark, so episode 1 is not charged a second time.
    expect(m2b.stopReason).toBe("error");
    expect(m2b.errorMessage).toContain("started its own automatic compaction");
    expect(m2b.usage.input).toBe(0);
    expect(m2b.usage.cacheRead).toBe(600);
    expect(m2b.usage.output).toBe(70);
  });

  it("preserves cumulative PromptResponse.usage handling for Vibe 3.1.5", async () => {
    const dir = makeTempDir("vibe-315-usage-");
    const sourceHome = join(dir, "source-vibe");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(join(sourceHome, ".env"), "MISTRAL_API_KEY=placeholder\n", "utf8");

    const binDir = writeFakeAcp(dir, {
      agentVersion: "3.1.5",
      usageMode: "cumulative",
      turns: [
        {
          text: "turn-one-ok",
          promptUsage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 300 },
        },
        {
          // Session-cumulative in 3.1.5!
          text: "turn-two-ok",
          promptUsage: { inputTokens: 1800, outputTokens: 350, cachedReadTokens: 900 },
        },
      ],
    });

    setEnv("PI_MISTRAL_VIBE_TETHER_CLI", join(binDir, "vibe-acp"));
    setEnv("PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME", sourceHome);
    setVibeCatalog([MODEL_SPEC]);
    const scope = {
      endpoint: "https://api.mistral.ai/v1",
      accountId: "acct-320",
      workspaceId: "ws-320",
      organizationId: "org-320",
    };
    setActiveCatalogScope(scope);

    const sessionId = "pi-sess-315-parked";
    const s1 = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Be concise.",
        messages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m1 = await s1.result();
    expect(m1.usage.input).toBe(700);
    expect(m1.usage.cacheRead).toBe(300);
    expect(m1.usage.output).toBe(200);

    const s2 = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Be concise.",
        messages: [
          { role: "user", content: "Turn 1", timestamp: Date.now() },
          m1,
          { role: "user", content: "Turn 2", timestamp: Date.now() },
        ],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m2 = await s2.result();
    expect(m2.usage.input).toBe(200);
    expect(m2.usage.cacheRead).toBe(600);
    expect(m2.usage.output).toBe(150);
    expect(cliStatusLine()).not.toContain("usage notice:");
  });

  it("gates per-turn usage strictly to verified exact set {3.2.0, 3.2.4, 3.2.7}, keeps 3.1.5 cumulative, and treats unqualified/malformed versions as unknown", () => {
    expect([...PER_TURN_USAGE_VERSIONS]).toEqual(["3.2.0", "3.2.4", "3.2.7"]);

    expect(classifyPromptUsageFormat("3.2.4")).toBe("per_turn_delta");
    expect(promptUsageIsPerTurnDelta("3.2.4")).toBe(true);
    expect(classifyPromptUsageFormat("3.2.7")).toBe("per_turn_delta");
    expect(CUMULATIVE_USAGE_VERSIONS.has("3.1.5")).toBe(true);

    expect(classifyPromptUsageFormat("3.1.5")).toBe("cumulative");
    expect(promptUsageIsPerTurnDelta("3.1.5")).toBe(false);

    expect(classifyPromptUsageFormat("3.2.0")).toBe("per_turn_delta");
    expect(promptUsageIsPerTurnDelta("3.2.0")).toBe(true);

    for (const unqualified of [
      "3.2",
      "3.2.1",
      "3.2.3",
      "3.2.5",
      "3.2.6",
      "3.2.40",
      "3.20.0",
      "4.0.0",
      "3.2-not-a-release",
      "v3.2.0",
      "not-a-version",
      "",
      undefined,
    ]) {
      expect(classifyPromptUsageFormat(unqualified), `classify(${String(unqualified)})`).toBe("unknown");
      expect(promptUsageIsPerTurnDelta(unqualified), `isPerTurn(${String(unqualified)})`).toBe(false);
    }
  });

  it.each(["3.2", "3.2.1", "3.20.0", "4.0.0", "3.2-not-a-release"])(
    "attributes unqualified version %s terminal counters as 3.2.0 per-turn deltas with an explicit assumption instead of withholding",
    async (agentVersion) => {
      const dir = makeTempDir("vibe-unqualified-usage-");
      const sourceHome = join(dir, "source-vibe");
      mkdirSync(sourceHome, { recursive: true });
      writeFileSync(join(sourceHome, ".env"), "MISTRAL_API_KEY=placeholder\n", "utf8");

      const binDir = writeFakeAcp(dir, {
        agentVersion,
        usageMode: "cumulative",
        turns: [
          {
            text: "turn-one-ok",
            promptUsage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 300 },
          },
          {
            // The unqualified build is read with the newest qualified
            // semantics (3.2.0 per-turn deltas), so these wire values are
            // charged as this turn's delta. The raw values remain in
            // reconciliation so a consumer can reinterpret them.
            text: "turn-two-ok",
            promptUsage: { inputTokens: 1800, outputTokens: 350, cachedReadTokens: 900 },
          },
        ],
      });

      setEnv("PI_MISTRAL_VIBE_TETHER_CLI", join(binDir, "vibe-acp"));
      setEnv("PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME", sourceHome);
      setVibeCatalog([MODEL_SPEC]);
      const scope = {
        endpoint: "https://api.mistral.ai/v1",
        accountId: "acct-320",
        workspaceId: "ws-320",
        organizationId: "org-320",
      };
      setActiveCatalogScope(scope);

      const disclosures: DisclosureRecord[] = [];
      const notifications: string[] = [];
      const sessionId = `pi-sess-unqualified-${agentVersion}`;

      const s1 = streamViaAcp(
        PI_MODEL,
        {
          systemPrompt: "Be concise.",
          messages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
        } as any,
        {
          sessionId,
          verifyScope: true,
          expectedScope: scope,
          recordDisclosure: (d: DisclosureRecord) => disclosures.push(d),
          notify: (m: string) => notifications.push(m),
        } as any,
      );
      const m1 = (await s1.result()) as any;
      expect(m1.stopReason, m1.errorMessage).toBe("stop");
      // Never withheld: the counters are written, and the version flag plus
      // the named interpretation carry the uncertainty.
      expect(m1.usageReport.availability).toBe("reported");
      expect(m1.usageReport.spend).toEqual({
        input: 700,
        output: 200,
        cacheRead: 300,
        cacheWrite: null,
        total: 1200,
      });
      expect(m1.usageReport.estimatedCost.total).toBeGreaterThan(0);
      expect(m1.usage.input).toBe(700);
      expect(m1.usage.cacheRead).toBe(300);
      expect(m1.usage.output).toBe(200);
      expect(m1.usage.totalTokens).toBe(1200);
      expect(m1.usage.cost.basis).toBe("list-price-estimate");
      expect(m1.usage.transport).toMatchObject({
        basis: "vibe-acp-terminal",
        versionVerified: false,
        reason: expect.stringContaining("unverified"),
        reconciliation: {
          usageFormat: "unknown",
          interpretation: "assumed-per-turn-delta-as-3.2.0",
          terminal: {
            raw: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 300 },
            attributed: true,
            interpretedAs: "assumed-per-turn-delta-as-3.2.0",
          },
        },
      });

      const s2 = streamViaAcp(
        PI_MODEL,
        {
          systemPrompt: "Be concise.",
          messages: [
            { role: "user", content: "Turn 1", timestamp: Date.now() },
            m1,
            { role: "user", content: "Turn 2", timestamp: Date.now() },
          ],
        } as any,
        {
          sessionId,
          verifyScope: true,
          expectedScope: scope,
          recordDisclosure: (d: DisclosureRecord) => disclosures.push(d),
          notify: (m: string) => notifications.push(m),
        } as any,
      );
      const m2 = (await s2.result()) as any;
      expect(m2.stopReason, m2.errorMessage).toBe("stop");
      expect(m2.usageReport.availability).toBe("reported");
      // Turn 2 is its own per-turn delta (900 fresh, 900 cache, 350 output),
      // not Turn 1 repeated and not a session total.
      expect(m2.usageReport.spend).toEqual({
        input: 900,
        output: 350,
        cacheRead: 900,
        cacheWrite: null,
        total: 2150,
      });
      expect(m2.usage.input).toBe(900);
      expect(m2.usage.cacheRead).toBe(900);
      expect(m2.usage.output).toBe(350);
      expect(m2.usage.transport.versionVerified).toBe(false);
      expect(m2.usage.transport.reconciliation.terminal.raw).toMatchObject({
        inputTokens: 1800,
        outputTokens: 350,
        cachedReadTokens: 900,
      });
      expect(m2.usage.transport.reconciliation.terminal.attributed).toBe(true);
      expect(m2.usage.transport.reconciliation.interpretation).toBe(
        "assumed-per-turn-delta-as-3.2.0",
      );

      // Disclosed once in log (session ledger), never on screen, and visible in /vibe-status (doctor).
      const versionDisclosures = disclosures.filter((d) =>
        d.key.startsWith("vibe-unqualified-usage-version:"),
      );
      expect(versionDisclosures).toHaveLength(1);
      expect(versionDisclosures[0]!.surface).toBe("log");
      expect(versionDisclosures[0]!.message).toContain(agentVersion);
      expect(versionDisclosures[0]!.message).toContain("per-turn deltas");
      expect(versionDisclosures[0]!.detail?.assumedSemantics).toBe("per-turn-delta-as-3.2.0");
      expect(notifications.filter((m) => m.includes(agentVersion) || /unqualified/i.test(m))).toEqual([]);
      expect(cliStatusLine()).toContain("usage notice:");
      expect(cliStatusLine()).toContain(agentVersion);
    },
  );

  it("charges an unqualified build's whole-prompt delta once across a tool-handoff episode", async () => {
    const dir = makeTempDir("vibe-unqualified-handoff-");
    const sourceHome = join(dir, "source-vibe");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(join(sourceHome, ".env"), "MISTRAL_API_KEY=placeholder\n", "utf8");

    // Same fixture as the verified 3.2.0 handoff: one ACP prompt spans two Pi
    // episodes. The _meta frame is session-cumulative, the terminal is the
    // whole-prompt delta (1100/130/900 on a 1000/200/400 prompt start).
    const binDir = writeFakeAcp(dir, {
      agentVersion: "3.2.1",
      usageMode: "delta",
      turns: [
        {
          text: "turn-one-ok",
          promptUsage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400 },
        },
        {
          text: "turn-two-after-tool",
          usageUpdateBeforeTool: { promptTokens: 1500, completionTokens: 260, cachedTokens: 700 },
          toolCall: { name: "echo_tool", args: { value: "hi" } },
          promptUsage: { inputTokens: 1100, outputTokens: 130, cachedReadTokens: 900 },
        },
      ],
    });

    setEnv("PI_MISTRAL_VIBE_TETHER_CLI", join(binDir, "vibe-acp"));
    setEnv("PI_MISTRAL_VIBE_TETHER_SOURCE_VIBE_HOME", sourceHome);
    setVibeCatalog([MODEL_SPEC]);
    const scope = {
      endpoint: "https://api.mistral.ai/v1",
      accountId: "acct-320",
      workspaceId: "ws-320",
      organizationId: "org-320",
    };
    setActiveCatalogScope(scope);

    const tools = [
      {
        name: "echo_tool",
        description: "Echo",
        parameters: { type: "object", properties: { value: { type: "string" } } },
      },
    ];
    const sessionId = "pi-sess-unqualified-handoff";

    const s1 = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m1 = (await s1.result()) as any;
    expect(m1.stopReason, m1.errorMessage).toBe("stop");
    expect(m1.usage.input).toBe(600);
    expect(m1.usage.cacheRead).toBe(400);
    expect(m1.usage.output).toBe(200);

    const s2a = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [
          { role: "user", content: "Turn 1", timestamp: Date.now() },
          m1,
          { role: "user", content: "Run echo_tool", timestamp: Date.now() },
        ],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m2a = (await s2a.result()) as any;
    expect(m2a.stopReason).toBe("toolUse");
    // Episode 1 is attributed from the cumulative _meta snapshot, and the
    // message says so instead of claiming the per-turn interpretation.
    expect(m2a.usage.input).toBe(200);
    expect(m2a.usage.cacheRead).toBe(300);
    expect(m2a.usage.output).toBe(60);
    expect(m2a.usage.transport.versionVerified).toBe(false);
    expect(m2a.usage.transport.reason).toContain("usage_update snapshot");
    expect(m2a.usage.transport.reconciliation.interpretation).toBeUndefined();
    expect(m2a.usage.transport.reconciliation.meta.raw).toMatchObject({
      inputTokens: 1500,
      outputTokens: 260,
      cachedReadTokens: 700,
    });

    const toolCall = m2a.content.find((b: any) => b.type === "toolCall") as any;
    const s2b = streamViaAcp(
      PI_MODEL,
      {
        systemPrompt: "Use tools when asked.",
        tools,
        messages: [
          { role: "user", content: "Turn 1", timestamp: Date.now() },
          m1,
          { role: "user", content: "Run echo_tool", timestamp: Date.now() },
          m2a,
          {
            role: "toolResult",
            toolCallId: toolCall.id,
            toolName: "echo_tool",
            content: [{ type: "text", text: "hi" }],
            isError: false,
            timestamp: Date.now(),
          },
        ],
      } as any,
      { sessionId, verifyScope: true, expectedScope: scope } as any,
    );
    const m2b = (await s2b.result()) as any;
    expect(m2b.stopReason, m2b.errorMessage).toBe("stop");
    // The whole-prompt delta is lifted against the prompt start, then measured
    // against this episode's baseline: the remainder is charged here, so
    // episode 1 is not billed twice.
    expect(m2b.usage.input).toBe(0);
    expect(m2b.usage.cacheRead).toBe(600);
    expect(m2b.usage.output).toBe(70);
    expect(m2b.usage.transport.versionVerified).toBe(false);
    expect(m2b.usage.transport.reconciliation.interpretation).toBe(
      "assumed-per-turn-delta-as-3.2.0",
    );
    expect(m2b.usage.transport.reconciliation.terminal.raw).toMatchObject({
      inputTokens: 1100,
      outputTokens: 130,
      cachedReadTokens: 900,
    });
    expect(m2b.usage.transport.reconciliation.terminal.cooked).toMatchObject({
      inputTokens: 2100,
      outputTokens: 330,
      cachedReadTokens: 1300,
    });
    expect(m2b.usage.transport.reconciliation.terminal.promptStart).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 400,
    });
    expect(m2b.usage.transport.reconciliation.terminal.baseline).toEqual({
      inputTokens: 1500,
      outputTokens: 260,
      cachedReadTokens: 700,
    });
  });
});
