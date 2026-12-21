import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  holdWriterLease,
  inventoryVendorSessions,
  qualifyStore,
  selectStore,
  withExclusiveConversation,
} from "pi-tether-core/retention";
import type { Store } from "pi-tether-core/retention";
import { descriptor, PROBE_INCARNATION_ID, provisionIncarnation } from "../src/retention.mjs";
import { CliProcess, queryVibeAccountStatus, retireAllCliProcesses, setActiveRetentionPi } from "../src/cli-process.js";
import { DATA_DIR_ENV, SOURCE_VIBE_HOME_ENV } from "../src/data-dir.js";
import { resetLoginFaultForTests } from "../src/login.js";
import { CLI_ENV } from "../src/process-manager.js";
import { cleanupRuntimeDir, resetRuntimeDirForTests } from "../src/runtime-dir.js";
import { cliStatus, resetStatusForTests } from "../src/cli-status.js";
import {
  allowanceAfterEach,
  FAKE_SCRIPT,
  makeFakePi,
  MODEL as FACTORY_MODEL,
  runTurn,
  setup as setupFactory,
} from "./vibe-allowance-harness.js";
import net from "node:net";
import { once } from "node:events";

const tracked: string[] = [];
function fixtureRoot(): string {
  // Self-contained root the core private walk accepts on an ordinary
  // machine: a fresh 0700 dir under the system temp root, realpath'd so no
  // symlinked ancestor sneaks in (the core retention test pattern).
  const base = realpathSync(mkdtempSync(join(tmpdir(), "t-retention-")));
  chmodSync(base, 0o700);
  tracked.push(base);
  return base;
}

afterEach(async () => {
  setActiveRetentionPi(undefined);
  await retireAllCliProcesses("retention-test-cleanup");
  cleanupRuntimeDir();
  resetRuntimeDirForTests();
  resetLoginFaultForTests();
  delete process.env.FAKE_RETENTION_MODE;
  delete process.env.FAKE_RETENTION_LOG;
  for (const base of tracked.splice(0)) {
    try {
      rmSync(base, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

function expectUnsafe(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect((error as Error).message).toBe("unsafe");
    expect((error as { code?: unknown }).code).toBe("unsafe");
    return;
  }
  throw new Error("expected the fixed unsafe error");
}

function addVendorSession(store: Store, id: string): string {
  const dir = join(store.root, "logs", "session", "unified", id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "meta.json"), `${JSON.stringify({ session: id })}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "CURRENT"), "gen1\n", { mode: 0o600 });
  return dir;
}

function joinRow(store: Store, id: string) {
  return {
    vendorConversationId: id,
    piSessionId: "pi-session-a",
    storeRef: store.storeRef,
    layout: store.layout,
    provider: descriptor.provider,
    parentVendorConversationId: null,
    vendorVersion: "3.1.5",
    at: 1_700_000_000_000,
    journal: { sessionId: "journal-a", entryId: `entry-${id}` },
    coverage: { journal: "recorded" as const },
  };
}

const FAKE_ACP_SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const mode = process.env.FAKE_RETENTION_MODE || "ok";
const logPath = process.env.FAKE_RETENTION_LOG;
function log(entry) {
  if (!logPath) return;
  try { fs.appendFileSync(logPath, JSON.stringify(entry) + "\n"); } catch {}
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
// Record, as the child's last act, how many writer claims its store holds:
// the lease must still be held while the writer is alive.
process.on("SIGTERM", () => {
  if (mode === "remove-link-on-term") {
    try { fs.unlinkSync(process.env.VIBE_HOME + "/.env"); } catch {}
  }
  process.exit(0);
});
process.on("exit", () => {
  const home = process.env.VIBE_HOME || "";
  const id = require("node:path").basename(home);
  const claims = require("node:path").join(home, "..", "..", "control", id, "claims");
  let count = null;
  try { count = fs.readdirSync(claims).length; } catch {}
  log({ dir: "child-exit", claims: count });
});
let configOptions = [
  { id: "agent", currentValue: "pi", options: [{ value: "pi" }] },
  { id: "mode", currentValue: "ask", options: [{ value: "ask" }] },
  { id: "model", currentValue: "fixture-model", options: [{ value: "fixture-model" }] },
  { id: "thinking", currentValue: "low", options: [{ value: "low" }] },
];
function readPrompt() {
  try { return fs.readFileSync(process.env.VIBE_HOME + "/prompts/pi.md", "utf8"); } catch { return ""; }
}
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === undefined) return;
  const id = msg.id;
  const params = msg.params || {};
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { agentInfo: { name: "vibe-acp", version: "3.1.5" } } });
  } else if (msg.method === "session/new") {
    const sessionId = mode === "bad-session-id" ? "bad session id" : crypto.randomUUID();
    try {
      const dir = process.env.VIBE_HOME + "/logs/session/unified/" + sessionId;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(dir + "/meta.json", JSON.stringify({ session: sessionId }) + "\n");
      fs.writeFileSync(dir + "/CURRENT", "gen1\n");
    } catch {}
    log({ dir: "session/new", sessionId, vibeHome: process.env.VIBE_HOME, promptReadback: readPrompt() });
    if (mode === "fail-new" || mode === "fail-new-remove-link") {
      if (mode === "fail-new-remove-link") {
        try { fs.unlinkSync(process.env.VIBE_HOME + "/.env"); } catch {}
      }
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: "synthetic session/new failure" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { sessionId, configOptions, modes: { availableModes: [{ id: "ask" }], currentModeId: "ask" } } });
  } else if (msg.method === "session/set_config_option") {
    const opt = configOptions.find((o) => o.id === params.configId);
    if (opt) opt.currentValue = params.value;
    log({ dir: "set_config_option", configId: params.configId, value: params.value });
    send({ jsonrpc: "2.0", id, result: { configOptions } });
  } else if (msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (msg.method === "_account/read") {
    send({ jsonrpc: "2.0", id, result: { budget: { usagePercentage: 0, resetAt: "2027-01-01T00:00:00Z", paygEnabled: false } } });
  } else if (msg.method === "_identity/read") {
    log({ dir: "identity" });
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 } } });
  } else if (id !== undefined && id !== null) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
  }
});
`;

function installFakeAcp(base: string, mode: string): string {
  const script = join(base, "fake-vibe-acp.cjs");
  writeFileSync(script, FAKE_ACP_SCRIPT, { mode: 0o755 });
  process.env[CLI_ENV] = script;
  process.env.FAKE_RETENTION_MODE = mode;
  return script;
}

function writeHostLogin(base: string): string {
  const hostHome = join(base, "host-home");
  mkdirSync(hostHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(hostHome, ".env"), "fixture-login-bytes\n", { mode: 0o600 });
  process.env[SOURCE_VIBE_HOME_ENV] = hostHome;
  return hostHome;
}

function readLog(logPath: string): any[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function openFake(input: {
  base: string;
  piSessionId: string;
  /** Journal owner proven by the retention surface; defaults to the pool key. */
  journalSessionId?: string;
  prompt: string;
  mode?: string;
  withRetentionPi?: boolean;
}): Promise<{ cli: CliProcess; logPath: string; joinData: () => any }> {
  installFakeAcp(input.base, input.mode ?? "ok");
  const hostHome = writeHostLogin(input.base);
  void hostHome;
  process.env[DATA_DIR_ENV] = input.base;
  const logPath = join(input.base, `fake-${input.piSessionId}.jsonl`);
  process.env.FAKE_RETENTION_LOG = logPath;
  const journalFile = join(input.base, `pi-${input.piSessionId}.jsonl`);
  const entries: any[] = [];
  let joinData: any;
  const retentionPi =
    input.withRetentionPi === false
      ? undefined
      : {
          appendEntry(type: string, data: unknown) {
            appendFileSync(logPath, `${JSON.stringify({ dir: "record-join", type, data })}\n`);
            joinData = data;
            const entry = { type: "custom", customType: type, data, id: `entry-${entries.length + 1}`, parentId: null };
            entries.push(entry);
            appendFileSync(journalFile, `${JSON.stringify(entry)}\n`);
          },
          sessionManager: {
            getSessionId: () => input.journalSessionId ?? input.piSessionId,
            getLeafId: () => null,
            getEntries: () => entries,
            getSessionFile: () => journalFile,
          },
        };
  // As session_start does in production: the surface given to open is the
  // active one, which CliProcess requires when it records the join.
  setActiveRetentionPi(retentionPi);
  const cli = await CliProcess.open({
    sessionId: input.piSessionId,
    requestSignature: "sig",
    systemPrompt: input.prompt,
    tools: [],
    handoffSocket: join(input.base, "handoff.sock"),
    modelId: "fixture-model",
    ...(retentionPi ? { retentionPi } : {}),
  });
  return { cli, logPath, joinData: () => joinData };
}

describe("descriptor identity and owned roots", () => {
  it("validates vendor-shaped ids and rejects traversal-shaped ones", () => {
    expect(descriptor.validateId(randomUUID())).toBe(true);
    expect(descriptor.validateId("acp-session-1")).toBe(true);
    expect(descriptor.validateId("")).toBe(false);
    expect(descriptor.validateId("../evil")).toBe(false);
    expect(descriptor.validateId("a/b")).toBe(false);
    expect(descriptor.validateId(".hidden")).toBe(false);
    expect(descriptor.validateId("a".repeat(200))).toBe(false);
    expect(descriptor.validateId("has space")).toBe(false);
  });

  it("confines owned roots to the vendor session directory and refuses invalid ids", () => {
    const id = randomUUID();
    expect(descriptor.ownedRoots(id)).toEqual([`logs/session/unified/${id}`]);
    expectUnsafe(() => descriptor.ownedRoots("../evil"));
    expectUnsafe(() => descriptor.ownedRoots(""));
    expect(descriptor.ownedRoots(id)).not.toContain(".env");
  });

  it("describes the per-incarnation layout with a testable writer model", () => {
    expect(descriptor.provider).toBe("mistral-vibe");
    expect(descriptor.layout).toBe("per-incarnation-v1");
    expect(descriptor.writerModel).toBe("exclusive-home");
  });
});

describe("store provision, resolution and selection", () => {
  it("returns no stores for an absent or unprovisioned home, without creating it", () => {
    const base = fixtureRoot();
    expect(descriptor.resolveStores({ override: join(base, "missing") })).toEqual([]);
    expect(descriptor.resolveStores({ override: base })).toEqual([]);
    expect(existsSync(join(base, "missing"))).toBe(false);
    expect(existsSync(join(base, "incarnations"))).toBe(false);
  });

  it("provisions idempotently and selects a non-first requested store", () => {
    const base = fixtureRoot();
    const config = { override: base };
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const stores = ids.map((id) => provisionIncarnation(config, id));
    expect(provisionIncarnation(config, ids[0]!).storeRef).toBe(stores[0]!.storeRef);
    const resolved = descriptor.resolveStores(config);
    expect(resolved).toHaveLength(3);
    expect(resolved.map((s) => s.root).sort()).toEqual(stores.map((s) => s.root).sort());
    // Request the store enumerated last, so taking the first one cannot pass.
    const requested = resolved[resolved.length - 1]!;
    const selected = selectStore(resolved, requested.storeRef);
    expect(selected.state).toBe("present");
    if (selected.state === "present") expect(selected.store.root).toBe(requested.root);
    expect(selectStore(resolved, "0".repeat(32))).toEqual({ state: "missing" });
  });

  it("rejects duplicate identities at selection time", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    expect(selectStore([store, store], store.storeRef)).toMatchObject({ state: "unsafe" });
  });

  it("refuses drifted bindings instead of listing them", () => {
    const base = fixtureRoot();
    const config = { override: base };
    const id = randomUUID();
    provisionIncarnation(config, id);
    const drifted = randomUUID();
    // Move both halves: the binding still names the old payload identity.
    renameSync(join(base, "incarnations", id), join(base, "incarnations", drifted));
    renameSync(join(base, "control", id), join(base, "control", drifted));
    expectUnsafe(() => descriptor.resolveStores(config));
  });

  it("refuses partially provisioned enumeration (payload without binding, control without payload)", () => {
    const base = fixtureRoot();
    const config = { override: base };
    provisionIncarnation(config, randomUUID());
    mkdirSync(join(base, "incarnations", randomUUID()), { mode: 0o700 });
    expectUnsafe(() => descriptor.resolveStores(config));
  });

  it("refuses a symlinked incarnation instead of following it", () => {
    const base = fixtureRoot();
    const config = { override: base };
    const store = provisionIncarnation(config, randomUUID());
    const linkId = randomUUID();
    symlinkSync(store.root, join(base, "incarnations", linkId));
    mkdirSync(join(base, "control", linkId), { mode: 0o700 });
    expectUnsafe(() => descriptor.resolveStores(config));
  });

  it("refuses a missing override beneath a linked ancestor instead of reporting no stores", () => {
    const base = fixtureRoot();
    const real = join(base, "real");
    mkdirSync(real, { mode: 0o700 });
    const link = join(base, "link");
    symlinkSync(real, link);
    expectUnsafe(() => descriptor.resolveStores({ override: join(link, "missing") }));
  });

  it("refuses a group-writable private root", () => {
    const base = fixtureRoot();
    chmodSync(base, 0o775);
    expectUnsafe(() => descriptor.resolveStores({ override: base }));
  });

  it("refuses invalid incarnation ids at provisioning", () => {
    const base = fixtureRoot();
    expectUnsafe(() => provisionIncarnation({ override: base }, "../evil"));
    expectUnsafe(() => provisionIncarnation({ override: base }, "not-a-uuid"));
  });
});

describe("listIds and sharedResidue", () => {
  it("lists vendor session directories and tolerates an absent unified dir", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    expect(descriptor.listIds(store)).toEqual([]);
    const a = randomUUID();
    const b = randomUUID();
    addVendorSession(store, b);
    addVendorSession(store, a);
    expect(descriptor.listIds(store)).toEqual([a, b].sort());
  });

  it("refuses symlinked and non-directory entries instead of following them", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const dir = addVendorSession(store, randomUUID());
    symlinkSync(dir, join(store.root, "logs", "session", "unified", randomUUID()));
    expectUnsafe(() => descriptor.listIds(store));
  });

  it("refuses a symlinked sessions directory instead of listing through it", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const sibling = join(base, "sibling");
    mkdirSync(join(sibling, "unified", "foreign"), { recursive: true, mode: 0o700 });
    mkdirSync(join(store.root, "logs"), { mode: 0o700 });
    symlinkSync(sibling, join(store.root, "logs", "session"));
    expectUnsafe(() => descriptor.listIds(store));
  });

  it("refuses a dangling sessions link instead of reporting an empty store", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    mkdirSync(join(store.root, "logs"), { mode: 0o700 });
    symlinkSync(join(base, "missing-target"), join(store.root, "logs", "session"));
    expectUnsafe(() => descriptor.listIds(store));
  });

  it("refuses disk ids that fail descriptor validation", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    addVendorSession(store, "bad session id");
    expectUnsafe(() => descriptor.listIds(store));
  });

  it("refuses a store root that is itself a symlink", () => {
    const base = fixtureRoot();
    const real = join(base, "real-store");
    mkdirSync(join(real, "logs", "session", "unified", randomUUID()), { recursive: true, mode: 0o700 });
    const link = join(base, "link-store");
    symlinkSync(real, link);
    expectUnsafe(() => descriptor.listIds({ root: link } as Store));
  });

  it("refuses a store root beneath a symlinked ancestor", () => {
    const base = fixtureRoot();
    const realRoot = join(base, "real");
    mkdirSync(realRoot, { mode: 0o700 });
    const store = provisionIncarnation({ override: realRoot }, randomUUID());
    addVendorSession(store, randomUUID());
    const link = join(base, "link");
    symlinkSync(realRoot, link);
    const linkedRoot = join(link, "incarnations", store.root.split("/").pop()!);
    expectUnsafe(() => descriptor.listIds({ ...store, root: linkedRoot }));
  });

  it("refuses a missing store root beneath a linked ancestor instead of reporting no sessions", () => {
    const base = fixtureRoot();
    const real = join(base, "real");
    mkdirSync(real, { mode: 0o700 });
    const link = join(base, "link");
    symlinkSync(real, link);
    expectUnsafe(() => descriptor.listIds({ root: join(link, "missing-store") } as Store));
  });

  it("reports known shared residue and never the login link", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    expect(descriptor.sharedResidue(store, randomUUID())).toEqual([]);
    writeFileSync(join(store.root, "cache.toml"), "x\n");
    mkdirSync(join(store.root, "logs"), { recursive: true, mode: 0o700 });
    writeFileSync(join(store.root, "logs", "vibe.log"), "log\n");
    writeFileSync(join(store.root, "vibehistory"), "history\n");
    symlinkSync(join(store.root, "cache.toml"), join(store.root, ".env"));
    const rows = descriptor.sharedResidue(store, randomUUID());
    expect(rows).toContainEqual({ relative: "cache.toml", reason: "shared-cache" });
    expect(rows).toContainEqual({ relative: "logs/vibe.log", reason: "shared-log" });
    expect(rows).toContainEqual({ relative: "vibehistory", reason: "shared-history" });
    expect(rows.some((row) => row.relative === ".env")).toBe(false);
  });
});

describe("core inventory over this descriptor", () => {
  it("maps disk and journal both ways with residue, read-only", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const mappedId = randomUUID();
    const unmappedId = randomUUID();
    const dir = addVendorSession(store, mappedId);
    addVendorSession(store, unmappedId);
    writeFileSync(join(store.root, "cache.toml"), "shared\n");
    const before = readdirSync(dir).sort();
    const inventory = inventoryVendorSessions(descriptor, store, { [mappedId]: [joinRow(store, mappedId)] });
    expect(inventory.state).toBe("present");
    expect(inventory.mapped).toHaveLength(1);
    expect(inventory.mapped[0]?.vendorConversationId).toBe(mappedId);
    expect(inventory.mapped[0]?.files.map((f) => f.relative)).toContain(
      `logs/session/unified/${mappedId}/meta.json`,
    );
    expect(inventory.unmapped).toEqual([unmappedId]);
    expect(inventory.residue.some((r) => r.relative === "cache.toml")).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(before);
  });

  it("refuses a symlinked file inside an owned root", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const id = randomUUID();
    const dir = addVendorSession(store, id);
    symlinkSync(join(dir, "meta.json"), join(dir, "linked.json"));
    const inventory = inventoryVendorSessions(descriptor, store, { [id]: [joinRow(store, id)] });
    expect(inventory).toMatchObject({ state: "unsafe", reason: "symlink" });
  });

  it("refuses a hardlinked file inside an owned root", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const id = randomUUID();
    const dir = addVendorSession(store, id);
    linkSync(join(dir, "meta.json"), join(dir, "meta-copy.json"));
    const inventory = inventoryVendorSessions(descriptor, store, { [id]: [joinRow(store, id)] });
    expect(inventory).toMatchObject({ state: "unsafe", reason: "hardlinked-file" });
  });

  it("refuses a special file inside an owned root", () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const id = randomUUID();
    const dir = addVendorSession(store, id);
    const made = spawnSync("mkfifo", [join(dir, "pipe")]);
    expect(made.status).toBe(0);
    const inventory = inventoryVendorSessions(descriptor, store, { [id]: [joinRow(store, id)] });
    expect(inventory).toMatchObject({ state: "unsafe", reason: "special-file" });
  });
});

describe("writer leases", () => {
  it("holds simultaneous writers, releases idempotently, and blocks exclusives while held", async () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const id = randomUUID();
    addVendorSession(store, id);
    const first = holdWriterLease(store, "vibe-acp");
    const second = holdWriterLease(store, "vibe-acp");
    expect(first.state).toBe("held");
    expect(second.state).toBe("held");

    const qualified = qualifyStore(descriptor, store, {
      exclusiveHome: true,
      closedSqliteSet: true,
      noUncontrolledWriters: true,
    });
    expect(qualified.state).toBe("qualified");
    if (qualified.state !== "qualified") return;
    let ran = false;
    const busy = await withExclusiveConversation(descriptor, qualified.store, [id], async () => {
      ran = true;
    });
    expect(busy.state).toBe("busy");
    expect(ran).toBe(false);

    if (first.state === "held") {
      expect(first.lease.release()).toMatchObject({ state: "released" });
      expect(first.lease.release()).toMatchObject({ state: "already-released" });
    }
    if (second.state === "held") second.lease.release();
    const done = await withExclusiveConversation(descriptor, qualified.store, [id], async () => {
      ran = true;
    });
    expect(done.state).toBe("done");
    expect(ran).toBe(true);
  });

  it("makes a writer that starts during exclusion busy without opening the store", async () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const id = randomUUID();
    addVendorSession(store, id);
    const qualified = qualifyStore(descriptor, store, {
      exclusiveHome: true,
      closedSqliteSet: true,
      noUncontrolledWriters: true,
    });
    expect(qualified.state).toBe("qualified");
    if (qualified.state !== "qualified") return;
    let insideState: string | undefined;
    const result = await withExclusiveConversation(descriptor, qualified.store, [id], async () => {
      insideState = holdWriterLease(store, "vibe-acp").state;
    });
    expect(result.state).toBe("done");
    expect(insideState).toBe("busy");
    // The busy writer backed its own claim out durably.
    const claims = readdirSync(join(store.controlDir, "claims"));
    expect(claims).toEqual([]);
  });

  it("leaves a crashed writer's claim protected until explicit reconciliation", async () => {
    const base = fixtureRoot();
    const store = provisionIncarnation({ override: base }, randomUUID());
    const id = randomUUID();
    addVendorSession(store, id);
    const coreRetention = join(process.cwd(), "node_modules", "pi-tether-core", "src", "retention.mjs");
    const childScript = join(base, "crash-claim.mjs");
    writeFileSync(
      childScript,
      [
        `import { holdWriterLease } from ${JSON.stringify(pathToFileURL(coreRetention).href)};`,
        `const store = JSON.parse(process.argv[2]);`,
        `const held = holdWriterLease(store, "crashed-writer");`,
        `process.stdout.write(held.state + "\\n", () => process.exit(held.state === "held" ? 0 : 3));`,
        "",
      ].join("\n"),
    );
    const child = spawn(process.execPath, [childScript, JSON.stringify(store)], { stdio: ["ignore", "pipe", "pipe"] });
    const output = await new Promise<string>((resolve, reject) => {
      let text = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        text += chunk;
      });
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve(text) : reject(new Error(`child exited ${code}: ${text}`))));
    });
    expect(output.trim()).toBe("held");

    const inventory = inventoryVendorSessions(descriptor, store, {});
    expect(inventory.state).toBe("present");
    expect(inventory.activeWriters).toHaveLength(1);
    expect(inventory.activeWriters[0]).toMatchObject({ state: "valid", role: "crashed-writer" });

    const qualified = qualifyStore(descriptor, store, {
      exclusiveHome: true,
      closedSqliteSet: true,
      noUncontrolledWriters: true,
    });
    expect(qualified.state).toBe("qualified");
    if (qualified.state !== "qualified") return;
    const busy = await withExclusiveConversation(descriptor, qualified.store, [id], async () => {});
    expect(busy.state).toBe("busy");
    // No automatic steal: the claim file is still there.
    expect(readdirSync(join(store.controlDir, "claims"))).toHaveLength(1);
  });
});

describe("live incarnation retention", () => {
  it("records the join right after session/new and keeps vendor files after retire", async () => {
    const base = fixtureRoot();
    const hostHome = writeHostLogin(base);
    const { cli, logPath, joinData } = await openFake({
      base,
      piSessionId: "pi-retention-1",
      prompt: "alpha prompt",
    });
    const entries = readLog(logPath);
    const dirs = entries.map((e) => e.dir);
    const newEntry = entries.find((e) => e.dir === "session/new");
    expect(newEntry).toBeDefined();
    const vendorId = newEntry.sessionId as string;
    expect(dirs.indexOf("record-join")).toBeGreaterThan(dirs.indexOf("session/new"));
    const firstConfig = dirs.indexOf("set_config_option");
    expect(firstConfig === -1 || dirs.indexOf("record-join") < firstConfig).toBe(true);
    expect(joinData()).toMatchObject({
      provider: "mistral-vibe",
      piSessionId: "pi-retention-1",
      storeRef: cli.storeRef,
      layout: "per-incarnation-v1",
      vendorConversationId: vendorId,
      parentVendorConversationId: null,
      vendorVersion: "3.1.5",
    });

    const metaPath = join(cli.vibeHome, "logs", "session", "unified", vendorId, "meta.json");
    expect(existsSync(metaPath)).toBe(true);
    expect(existsSync(join(cli.vibeHome, ".env"))).toBe(true);

    await cli.retire(["test-retire"]);

    // The writer lease was still held when the child exited; released after.
    expect(readLog(logPath).filter((e) => e.dir === "child-exit")).toEqual([{ dir: "child-exit", claims: 1 }]);

    // Vendor originals survive; only the login link itself is gone.
    expect(existsSync(metaPath)).toBe(true);
    expect(existsSync(join(cli.vibeHome, ".env"))).toBe(false);
    expect(existsSync(join(hostHome, ".env"))).toBe(true);
    const stores = descriptor.resolveStores({ override: base });
    expect(stores).toHaveLength(1);
    expect(descriptor.listIds(stores[0]!)).toEqual([vendorId]);
    expect(readdirSync(join(stores[0]!.controlDir, "claims"))).toEqual([]);
  });

  it("keeps concurrent sessions with different prompts isolated, then both survive retire", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    const a = await openFake({ base, piSessionId: "pi-retention-a", prompt: "alpha prompt" });
    const b = await openFake({ base, piSessionId: "pi-retention-b", prompt: "beta prompt" });
    expect(a.cli.vibeHome).not.toBe(b.cli.vibeHome);
    expect(readFileSync(join(a.cli.vibeHome, "prompts", "pi.md"), "utf8")).toBe("alpha prompt");
    expect(readFileSync(join(b.cli.vibeHome, "prompts", "pi.md"), "utf8")).toBe("beta prompt");
    const aLog = readLog(a.logPath).find((e) => e.dir === "session/new");
    const bLog = readLog(b.logPath).find((e) => e.dir === "session/new");
    expect(aLog.promptReadback).toBe("alpha prompt");
    expect(bLog.promptReadback).toBe("beta prompt");
    await a.cli.retire(["test-a"]);
    await b.cli.retire(["test-b"]);
    expect(existsSync(join(a.cli.vibeHome, "logs", "session", "unified", aLog.sessionId, "meta.json"))).toBe(true);
    expect(existsSync(join(b.cli.vibeHome, "logs", "session", "unified", bLog.sessionId, "meta.json"))).toBe(true);
    expect(descriptor.resolveStores({ override: base })).toHaveLength(2);
  });

  it("retains vendor files from a failed init after observed child exit", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    await expect(
      openFake({ base, piSessionId: "pi-retention-fail", prompt: "doomed prompt", mode: "fail-new" }),
    ).rejects.toThrow(/synthetic session\/new failure/);
    const stores = descriptor.resolveStores({ override: base });
    expect(stores).toHaveLength(1);
    const ids = descriptor.listIds(stores[0]!);
    expect(ids).toHaveLength(1);
    expect(
      existsSync(join(stores[0]!.root, "logs", "session", "unified", ids[0]!, "meta.json")),
    ).toBe(true);
    expect(readdirSync(join(stores[0]!.controlDir, "claims"))).toEqual([]);
    // Clean failed-init teardown removes the verified adapter login link.
    expect(existsSync(join(stores[0]!.root, ".env"))).toBe(false);
  });

  it("keeps the writer claim when session/new fails after the login link vanished", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    await expect(
      openFake({ base, piSessionId: "pi-retention-fail-link", prompt: "doomed prompt", mode: "fail-new-remove-link" }),
    ).rejects.toThrow(/synthetic session\/new failure/);
    const stores = descriptor.resolveStores({ override: base });
    expect(stores).toHaveLength(1);
    const ids = descriptor.listIds(stores[0]!);
    expect(ids).toHaveLength(1);
    // The final post-exit login check failed, so the claim is retained for
    // explicit reconciliation instead of being silently released.
    expect(readdirSync(join(stores[0]!.controlDir, "claims"))).toHaveLength(1);
  });

  it("keeps the writer claim and login link after an abrupt child exit", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    const { cli, logPath } = await openFake({ base, piSessionId: "pi-retention-crash", prompt: "crash prompt" });
    const vendorId = readLog(logPath).find((e) => e.dir === "session/new").sessionId as string;
    const metaPath = join(cli.vibeHome, "logs", "session", "unified", vendorId, "meta.json");
    expect(existsSync(metaPath)).toBe(true);
    const exited = new Promise<void>((resolve) => {
      (cli as any).proc.once("exit", () => resolve());
    });
    (cli as any).proc.kill("SIGKILL");
    await exited;
    await cli.retire(["after-crash"]);
    expect(existsSync(metaPath)).toBe(true);
    const stores = descriptor.resolveStores({ override: base });
    expect(stores).toHaveLength(1);
    // A crash leaves the protected claim and the login link in place for
    // explicit reconciliation (design section 6.3 crash rule); neither is
    // released or removed on an unverified teardown.
    expect(readdirSync(join(stores[0]!.controlDir, "claims"))).toHaveLength(1);
    expect(existsSync(join(cli.vibeHome, ".env"))).toBe(true);
  });

  it("reuses one persistent probe store for every sessionless account check", async () => {
    const base = fixtureRoot();
    const hostHome = writeHostLogin(base);
    installFakeAcp(base, "ok");
    process.env[DATA_DIR_ENV] = base;
    process.env.FAKE_RETENTION_LOG = join(base, "probe.jsonl");
    await queryVibeAccountStatus({});
    await queryVibeAccountStatus({});
    const stores = descriptor.resolveStores({ override: base });
    expect(stores).toHaveLength(1);
    expect(stores[0]!.root.endsWith(PROBE_INCARNATION_ID)).toBe(true);
    // Never deleted by the tether: the store and its login link persist,
    // the host login is untouched, and no writer claim is left behind.
    expect(lstatSync(join(stores[0]!.root, ".env")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(hostHome, ".env"), "utf8")).toBe("fixture-login-bytes\n");
    expect(readdirSync(join(stores[0]!.controlDir, "claims"))).toEqual([]);
  });

  it("lets overlapping sessionless checks share the probe store", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    installFakeAcp(base, "ok");
    process.env[DATA_DIR_ENV] = base;
    process.env.FAKE_RETENTION_LOG = join(base, "probe.jsonl");
    const both = await Promise.allSettled([queryVibeAccountStatus({}), queryVibeAccountStatus({})]);
    expect(both.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const stores = descriptor.resolveStores({ override: base });
    expect(stores).toHaveLength(1);
    expect(readdirSync(join(stores[0]!.controlDir, "claims"))).toEqual([]);
  });

  it("keeps the probe claim when the probe removes its login link at exit, surfaces the fault, and refuses later probes without new claims", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    installFakeAcp(base, "remove-link-on-term");
    process.env[DATA_DIR_ENV] = base;
    process.env.FAKE_RETENTION_LOG = join(base, "probe.jsonl");
    resetStatusForTests();
    // The post-exit login check fails: the fault surfaces to the caller
    // (never a successful reading over it) and into status.
    await expect(queryVibeAccountStatus({})).rejects.toThrow(/STOP, retain the private config/);
    expect(cliStatus().lastError).toMatch(/STOP, retain the private config/);
    const stores = descriptor.resolveStores({ override: base });
    expect(stores).toHaveLength(1);
    expect(stores[0]!.root.endsWith(PROBE_INCARNATION_ID)).toBe(true);
    expect(existsSync(join(stores[0]!.root, ".env"))).toBe(false);
    // The post-exit login check failed, so the claim stays protected for
    // reconciliation (design section 6.3 crash rule).
    expect(readdirSync(join(stores[0]!.controlDir, "claims"))).toHaveLength(1);
    // Later probes refuse on the recorded login fault before taking a
    // new lease, so the protected claim does not grow per read.
    await expect(queryVibeAccountStatus({})).rejects.toThrow(/STOP, retain the private config/);
    await expect(queryVibeAccountStatus({})).rejects.toThrow(/STOP, retain the private config/);
    expect(readdirSync(join(stores[0]!.controlDir, "claims"))).toHaveLength(1);
  });
});

describe("vendor-session joins", () => {
  it("joins to the proven journal owner, not the process pool key", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    const { cli, joinData } = await openFake({
      base,
      piSessionId: "pool-key-only",
      journalSessionId: "journal-owner-a",
      prompt: "owner prompt",
    });
    expect(joinData()).toMatchObject({
      provider: "mistral-vibe",
      piSessionId: "journal-owner-a",
    });
    await cli.retire(["test-owner"]);
  });

  it("surfaces unmapped coverage instead of appending an invalid vendor id", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    resetStatusForTests();
    const { cli, joinData } = await openFake({
      base,
      piSessionId: "pi-retention-badid",
      prompt: "bad id prompt",
      mode: "bad-session-id",
    });
    expect(joinData()).toBeUndefined();
    expect(cliStatus().lastError).toMatch(/unmapped/);
    await cli.retire(["test-badid"]);
  });

  it("surfaces unmapped coverage when no journal owner is proven", async () => {
    const base = fixtureRoot();
    writeHostLogin(base);
    resetStatusForTests();
    const { cli } = await openFake({
      base,
      piSessionId: "pi-retention-noowner",
      prompt: "no owner prompt",
      withRetentionPi: false,
    });
    expect(cliStatus().lastError).toMatch(/unmapped/);
    await cli.retire(["test-noowner"]);
  });

  it("records a join for a sessionless streamSimple through the extension factory", async () => {
    const p = await setupFactory({}, "session-a");
    try {
      const stream: any = p.providers[0].config.streamSimple(
        FACTORY_MODEL,
        {
          systemPrompt: "sys",
          messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
          tools: [],
        },
        {},
      );
      const message = await stream.result();
      expect(message.stopReason).toBe("stop");
      const joins = p.appended.filter((entry) => entry.entryType === "pi-tether-core:vendor-session/v1");
      expect(joins).toHaveLength(1);
      expect(joins[0]!.data).toMatchObject({
        provider: "mistral-vibe",
        piSessionId: "session-a",
        parentVendorConversationId: null,
      });
      expect(String(joins[0]!.data.vendorConversationId)).toMatch(/^acp-fake-/);
    } finally {
      await allowanceAfterEach();
    }
  });

  // Hold the fake vendor at one RPC method while the test moves the Pi
  // session, then release it: the open captured its initiating session
  // before the move, so the vendor-session join must be refused.
  async function gateAt(
    p: Awaited<ReturnType<typeof setupFactory>>,
    method: string,
    action: () => Promise<any>,
    between: () => Promise<any>,
  ): Promise<any> {
    const addr = join(process.env.TMPDIR!, "gate");
    const server = net.createServer();
    server.listen(addr);
    await once(server, "listening");
    const connected = once(server, "connection");
    const marker = `if (method === "${method}") {`;
    expect(FAKE_SCRIPT.includes(marker)).toBe(true);
    writeFileSync(
      (p as any).fake.bin,
      FAKE_SCRIPT.replace(
        marker,
        marker + `await new Promise(ok=>require('node:net').createConnection(${JSON.stringify(addr)}).on('end',ok));`,
      ),
    );
    const work = action();
    const [client] = (await connected) as any[];
    try {
      await between();
    } finally {
      client.end();
      server.close();
    }
    return await work;
  }

  const factoryJoins = (p: Awaited<ReturnType<typeof setupFactory>>) =>
    p.appended.filter((entry) => entry.entryType === "pi-tether-core:vendor-session/v1");
  const factoryContext = {
    systemPrompt: "test",
    messages: [{ role: "user", content: "test", timestamp: Date.now() }],
    tools: [],
  };

  it("refuses the join when a sessionless turn's session switches during session/new", async () => {
    const p = await setupFactory({}, "session-a");
    try {
      resetStatusForTests();
      const ephemeral = () =>
        p.providers[0].config.streamSimple(FACTORY_MODEL, factoryContext, {}).result();
      const message = await gateAt(p, "session/new", ephemeral, async () => {
        await p.emit(
          "session_start",
          { type: "session_start" },
          makeFakePi("session-b").ctx,
        );
      });
      // The turn itself completes; only the join is refused, surfaced as
      // unmapped coverage, and nothing lands in the new session's journal.
      expect(message.stopReason).toBe("stop");
      expect(factoryJoins(p)).toHaveLength(0);
      expect(cliStatus().lastError).toMatch(/unmapped/);
    } finally {
      await allowanceAfterEach();
    }
  });

  it("refuses the join when the session switches before the stream reaches CliProcess.open", async () => {
    const p = await setupFactory({}, "session-a");
    try {
      resetStatusForTests();
      // The switch lands after streamFn starts the stream but before the
      // provider's setup reaches CliProcess.open: only the surface pinned
      // when the stream started may receive the join.
      const stream = p.providers[0].config.streamSimple(FACTORY_MODEL, factoryContext, {});
      await p.emit("session_start", { type: "session_start" }, makeFakePi("session-b").ctx);
      const message = await stream.result();
      expect(message.stopReason).toBe("stop");
      expect(factoryJoins(p)).toHaveLength(0);
      expect(cliStatus().lastError).toMatch(/unmapped/);
    } finally {
      await allowanceAfterEach();
    }
  });

  it("refuses the join when the session is reloaded under the same id during session/new", async () => {
    const p = await setupFactory({}, "session-a");
    try {
      resetStatusForTests();
      const message = await gateAt(p, "session/new", () => runTurn(p as any), async () => {
        await p.emit(
          "session_start",
          { type: "session_start" },
          makeFakePi(p.sessionId).ctx,
        );
      });
      expect(message.stopReason).toBe("stop");
      expect(factoryJoins(p)).toHaveLength(0);
      expect(cliStatus().lastError).toMatch(/unmapped/);
    } finally {
      await allowanceAfterEach();
    }
  });
});
