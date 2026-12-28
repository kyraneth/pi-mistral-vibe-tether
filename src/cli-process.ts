/**
 * One live `vibe-acp` connection that outlives a single Pi call.
 *
 * Pi owns the transcript; this connection caches the acknowledged prefix and
 * the ACP session that produced it. It stays alive:
 * - through a handoff: the transport blocks inside a Pi MCP tool call, Pi's
 *   stream ends at `toolcall_end`, and the next Pi call answers that same
 *   blocked call;
 * - between turns: after the prompt terminal the process is parked and the
 *   next user message is sent to the same ACP session.
 *
 * Exactly one episode (one Pi call) is attached at a time. Permission
 * requests are answered here, attached or not: the transport must never wait
 * on one.
 */

import { findVibeInvocations, joinPromptText, type VibeCommandNames } from "./vibe-invocations.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { holdWriterLease, recordVendorSession } from "pi-tether-core/retention";
import type { RetentionPi, Store, VendorSessionJoin, WriterLease } from "pi-tether-core/retention";
import { AcpClient, AcpRpcError, CLIENT_CAPABILITIES, CLIENT_INFO } from "./acp-client.js";
import {
  createSessionUsageWatermark,
  type AcpPromptResult,
  type CumulativeUsageSnapshot,
  type SessionUsageWatermark,
} from "./event-bridge.js";
import { normalizeVibeHomePath } from "./data-dir.js";
import {
  MCP_SERVER_NAME,
  sessionMcpServer,
  writeToolSchema,
  type AcpMcpServerStdio,
  type ToolDefinition,
} from "./mcp-config.js";
import {
  handoffSecretFile,
  registerHandoffTarget,
  unregisterHandoffTarget,
  type HandoffInvocation,
  type HandoffResult,
} from "./handoff-broker.js";
import { assertLoginSafe, linkHostLogin, type LoginVerification } from "./login.js";
import { modelOptionsFromConfigOptions } from "./catalog.js";
import {
  DEFAULT_MISTRAL_API_BASE,
  scopeFromIdentityPayload,
  scopesEqual,
  type VibeCatalogScope,
} from "./model-discovery.js";
import {
  captureStderr,
  forceKillProcess,
  spawnAcpProbe,
  spawnVibeAcp,
} from "./process-manager.js";
import { recordStatus, type VibeAccountInfo } from "./cli-status.js";
import { VibeInvocationRefusedError, sanitizeUntrustedDiagnostic, VibeProcessExitError, nameUnsafeDataDir } from "./errors.js";

import {
  unqualifiedUsageVersionDisclosure,
  type ParkedProcessExitInfo,
} from "./degradations.js";
import {
  isAuthorizedNativeSearchTool,
  isValidNativeSearchInput,
  watchNativeSearch,
  type NativeSearchEntry,
  type NativeSearchWatcher,
} from "./native-search.js";
import type { PromptBlock } from "./pi-context.js";
import { stageSessionVibeHome } from "./vibe-config.js";
import { runtimeDir } from "./runtime-dir.js";
import { stageProbeVibeHome } from "./vibe-config.js";
import { provisionIncarnation, PROBE_INCARNATION_ID, LAYOUT as RETENTION_LAYOUT, PROVIDER as RETENTION_PROVIDER, descriptor as retentionDescriptor } from "./retention.mjs";
import { vibeScopeDigest, vibeScopeRef } from "./vibe-scope-ref.js";
import { retryNoticeFact } from "./retry-notice.js";

/** Provision a store; a private-folder refusal is rethrown with core's reason. */
function provisionStore(id: string): ReturnType<typeof provisionIncarnation> {
  try {
    return provisionIncarnation(undefined, id);
  } catch (error) {
    throw nameUnsafeDataDir(error);
  }
}

const VIBE_BUILTINS: ReadonlySet<string> = new Set([
  "read_file",
  "write_file",
  "edit",
  "bash",
  "grep",
  "glob",
  "web_fetch",
  "skill",
  "task",
  "run_typescript",
  "search_tool_functions",
]);

function sanitizeToolName(name: string): string {
  const sanitized = name.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[0-9]/.test(sanitized) ? `_${sanitized}` : sanitized;
}

/**
 * Authorize a transport tool request only when it names a Pi-declared tool
 * on the `pi` MCP server. Built-ins and undeclared names are denied even
 * when they happen to appear in the declared set.
 */
export function isAuthorizedPiTool(
  toolName: string | undefined,
  declaredNames: ReadonlySet<string>,
): boolean {
  if (!toolName) return false;
  if (VIBE_BUILTINS.has(toolName)) return false;
  for (const name of declaredNames) {
    const sanitized = sanitizeToolName(name);
    if (
      toolName === `mcp_pi.${name}` ||
      toolName === `mcp_pi.${sanitized}` ||
      toolName === `pi_${name}` ||
      toolName === `pi.${name}` ||
      toolName === `pi_${sanitized}`
    ) {
      return true;
    }
  }
  return false;
}

/** What an attached episode receives. */
export interface EpisodeSink {
  onUpdate(update: any): void | Promise<void>;
  /**
   * The ACP prompt terminal (`{stopReason, usage}`) exactly as the transport
   * reported it, with the session watermark observed before that prompt.
   * One prompt can span several Pi episodes through tool handoffs, so the
   * bridge needs the prompt start, not just the episode baseline, to read a
   * per-turn terminal without re-charging an earlier episode.
   */
  onPromptResult(
    result: AcpPromptResult,
    promptStartUsage: CumulativeUsageSnapshot,
  ): void | Promise<void>;
  onHandoffCall(invocation: HandoffInvocation): void | Promise<void>;
  onClose(code: number | null, signal: NodeJS.Signals | null): void | Promise<void>;
  onFatal(error: unknown): void | Promise<void>;
}

function isLoginFault(error: unknown): boolean {
  return error instanceof Error && error.message.includes("STOP, retain the private config");
}

export interface OpenInput {
  /**
   * Process pool key only: it keys the parked-process pool and staged
   * files, and is not by itself the journal owner (see
   * `retentionSessionId`).
   */
  sessionId: string;
  requestSignature: string;
  systemPrompt: string;
  tools: readonly ToolDefinition[];
  handoffSocket: string;
  modelId: string;
  /** Vibe auto-compaction threshold staged for `modelId` (see `stageSessionVibeHome`). */
  autoCompactThreshold?: number;
  effort?: string;
  signal?: AbortSignal;
  nativeSearch?: boolean;
  onNativeSearch?: (entry: NativeSearchEntry) => void;
  attestedScope?: VibeCatalogScope;
  verifyIdentityScope?: VibeCatalogScope;
  onIdentityVerified?: (scope: VibeCatalogScope) => void;
  /**
   * Composed journal surface for the vendor-session join
   * (`{ appendEntry: pi.appendEntry, sessionManager: ctx.sessionManager }`).
   * When absent, the module-level active surface (set at session start) is
   * used; without either, no join is recorded and the vendor files stay
   * protected as unmapped.
   */
  retentionPi?: RetentionPi;
  /**
   * Proven journal owner for the vendor-session join, when the caller
   * (Pi) supplied the initiating session id. When absent, the owner is
   * proven from the retention surface itself
   * (`retentionPi.sessionManager.getSessionId()`); the pool key above is
   * never used as a substitute, so a sessionless `streamSimple` still
   * joins correctly or surfaces unmapped coverage.
   */
  retentionSessionId?: string;
  /** Effective endpoint for opaque lane identity in provider facts. */
  endpoint?: string;
  /** Provider-fact sink from the shared usage recorder. */
  recordFact?: (event: string, data: unknown) => unknown;
}

let activeRetentionPi: RetentionPi | undefined;

/** Bind the journal surface of the initiating Pi session (factory wiring). */
export function setActiveRetentionPi(pi: RetentionPi | undefined): void {
  activeRetentionPi = pi;
}

export function getActiveRetentionPi(): RetentionPi | undefined {
  return activeRetentionPi;
}

/**
 * Remove the adapter-staged login (the `.env` symlink and the copied OIDC
 * token files) from the private home after the child has exited and the login
 * verified intact. Never follows a link or touches the host login.
 */
function unlinkLoginLink(vibeHome: string): void {
  const link = join(vibeHome, ".env");
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
  } catch {
    /* already gone, or not ours to remove */
  }
  for (const name of ["oidc_tokens.json", "auth_mechanism.json"]) {
    const staged = join(vibeHome, name);
    try {
      const state = lstatSync(staged);
      if (state.isFile() || state.isSymbolicLink()) unlinkSync(staged);
    } catch {
      /* already gone, or not ours to remove */
    }
  }
}

/**
 * Surface vendor files left without a journal join. The files stay
 * protected as unmapped (never deleted); the fixed status text carries no
 * session identifiers.
 */
function surfaceUnmappedVendorSession(reason: string): void {
  recordStatus({
    lastError: `vendor session files retained as unmapped (${reason}); no join was recorded`,
  });
}

/**
 * The journal owner proven for a vendor-session join: the explicit
 * initiating session when Pi supplied one, else the retention surface's
 * own current session. The process pool key is never an owner substitute.
 */
function provenJournalOwner(
  retentionPi: RetentionPi,
  explicit: string | undefined,
): string | undefined {
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  try {
    const id = retentionPi.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The retention surface, its session manager and the proven journal
 * owner, captured synchronously when an open starts — before any
 * `await`. The vendor-session join made after `session/new` is written
 * only for exactly this capture: the surface object and manager are the
 * initiating session's identity (a later session start, including a
 * same-ID reload, installs a new surface/manager), and core's
 * `recordVendorSession` re-checks the manager's current session id
 * against the captured owner, refusing a stale owner.
 */
interface RetentionSurfaceCapture {
  surface: RetentionPi | undefined;
  manager: RetentionPi["sessionManager"] | undefined;
  owner: string | undefined;
}

function captureRetentionSurface(input: OpenInput): RetentionSurfaceCapture {
  const surface = input.retentionPi ?? activeRetentionPi;
  return {
    surface,
    manager: surface?.sessionManager,
    owner: surface ? provenJournalOwner(surface, input.retentionSessionId) : undefined,
  };
}

export class VibeScopeVerificationError extends Error {
  readonly kind: "mismatch" | "unverified";
  readonly attestedScope?: VibeCatalogScope;
  readonly detail?: string;
  constructor(
    kind: "mismatch" | "unverified",
    options?: { attestedScope?: VibeCatalogScope; detail?: string },
  ) {
    super(
      kind === "mismatch"
        ? "Mistral Vibe account or endpoint changed since the model list was saved. Run /vibe-login or /vibe-status refresh before sending a prompt."
        : `Could not verify the signed-in Mistral Vibe account before running${options?.detail ? ": " + options.detail : ""}. Run /vibe-login or /vibe-status refresh.`,
    );
    this.name = "VibeScopeVerificationError";
    this.kind = kind;
    this.attestedScope = options?.attestedScope ? { ...options.attestedScope } : undefined;
    this.detail = options?.detail;
  }
}

const parked = new Map<string, CliProcess>();
const live = new Set<CliProcess>();
const pendingRetires = new Set<Promise<void>>();
const unexpectedParkedExits = new Map<string, ParkedProcessExitInfo>();

export function takeUnexpectedParkedExit(sessionId: string): ParkedProcessExitInfo | undefined {
  const info = unexpectedParkedExits.get(sessionId);
  if (info !== undefined) unexpectedParkedExits.delete(sessionId);
  return info;
}

export function getCliProcess(sessionId: string): CliProcess | undefined {
  return parked.get(sessionId);
}

export function activeCliProcessCount(): number {
  let count = 0;
  for (const cli of live) {
    if (!cli.retired) count += 1;
  }
  for (const cli of parked.values()) {
    if (!cli.retired && !live.has(cli)) count += 1;
  }
  return count;
}

export async function retireCliProcess(
  sessionId: string,
  reason: string,
): Promise<void> {
  unexpectedParkedExits.delete(sessionId);
  const cli = parked.get(sessionId);
  if (!cli) return;
  parked.delete(sessionId);
  await cli.retire([reason]);
}

export async function retireAllCliProcesses(reason: string): Promise<void> {
  const entries = [...parked.entries()];
  parked.clear();
  unexpectedParkedExits.clear();
  const toRetire = new Set<CliProcess>([...live]);
  for (const [, cli] of entries) toRetire.add(cli);
  await Promise.all([...toRetire].map((cli) => cli.retire([reason])));
  await Promise.all([...pendingRetires]);
}

export async function retireParkedCliProcessesOutsideScope(
  nextScope: VibeCatalogScope | undefined,
  reason: string,
): Promise<void> {
  const toRetire: CliProcess[] = [];
  for (const [sessionId, cli] of [...parked.entries()]) {
    if (cli.turnInFlight === true) continue;
    if (nextScope === undefined || !scopesEqual(cli.attestedScope, nextScope)) {
      parked.delete(sessionId);
      unexpectedParkedExits.delete(sessionId);
      toRetire.push(cli);
    }
  }
  await Promise.all(toRetire.map((cli) => cli.retire([reason])));
}

export {
  CUMULATIVE_USAGE_VERSIONS,
  PER_TURN_USAGE_VERSIONS,
  classifyPromptUsageFormat,
  promptUsageIsPerTurnDelta,
  type PromptUsageFormat,
} from "./vibe-usage-versions.js";
import { classifyPromptUsageFormat } from "./vibe-usage-versions.js";

/**
 * Last check on the exact payload: refuse, before anything is sent, a prompt
 * whose text Vibe would still act on as a command, `/loop` or skill.
 */
export function assertNoVibeInvocations(blocks: PromptBlock[], names: VibeCommandNames): void {
  const texts = blocks.flatMap((block) => (block.type === "text" ? [block.text] : []));
  const remaining = findVibeInvocations(joinPromptText(texts), names);
  if (remaining.length > 0) throw new VibeInvocationRefusedError(remaining.length);
}

export class CliProcess {
  readonly piSessionId: string;
  readonly requestSignature: string;
  /** Acknowledged history prefix on this ACP session. */
  piHistory: { length: number; hash: string } | undefined;
  /** Session-cumulative usage watermark shared across broker episodes. */
  readonly usageWatermark: SessionUsageWatermark = createSessionUsageWatermark();
  get cumulativeUsage(): CumulativeUsageSnapshot {
    return this.usageWatermark.current();
  }
  set cumulativeUsage(next: CumulativeUsageSnapshot) {
    this.usageWatermark.advance(next);
  }
  compactionTainted = false;
  retired = false;
  /** Lowercased names from Vibe's latest `available_commands_update`. */
  vibeCommandNames: VibeCommandNames;
  attestedScope: VibeCatalogScope | undefined;
  /** Server version from ACP `initialize.agentInfo.version`. */
  agentVersion = "unknown";
  /** ACP session id (the transport's own handle). */
  acpSessionId = "";
  readonly sessionKey: string;
  exitCode: number | null = null;
  exitSignal: NodeJS.Signals | null = null;

  private sink: EpisodeSink | undefined;
  private promptInFlight = false;
  /**
   * Initiation-pinned fact recorder for the in-flight prompt only. Set by
   * each sendPrompt call; a parked process never reuses a previous turn's
   * recorder for a later turn's retry notices.
   */
  private retryRecordFact: ((event: string, data: unknown) => unknown) | undefined;
  private retryScopeRef: string | undefined;
  private retryScopeKey: string | undefined;
  private handoffs: HandoffInvocation[] = [];
  private pending = new Map<string, HandoffInvocation>();
  /** Tool calls actually delivered to Pi via sink.onHandoffCall. */
  private surfacedIds = new Set<string>();
  private readonly toolNamesByCallId = new Map<string, string>();
  private readonly toolInputsByCallId = new Map<string, unknown>();
  private readonly toolMetaByCallId = new Map<string, unknown>();
  private readonly nativeSearchEnabled: boolean;
  private readonly onNativeSearch: ((entry: NativeSearchEntry) => void) | undefined;
  private nativeSearchWatcher: NativeSearchWatcher | undefined;
  private readonly getStderr: () => string;
  private readonly declaredNames: ReadonlySet<string>;
  readonly incarnationRoot: string;
  readonly vibeHome: string;
  private readonly verifyLogin: (() => Promise<LoginVerification>) | undefined;
  private readonly store: Store;
  private lease: WriterLease | undefined;
  /** The process exited on its own (crash/abrupt), not by our teardown. */
  private unexpectedExit = false;
  private retiring: Promise<void> | undefined;
  private readonly statusControllers = new Set<AbortController>();

  private constructor(
    readonly proc: ChildProcess,
    private readonly client: AcpClient,
    private readonly input: OpenInput,
    private readonly toolsPath: string | undefined,
    private readonly sessionKeyInit: string,
    getStderr: () => string,
    extra: { incarnationRoot: string; vibeHome: string; verifyLogin: (() => Promise<LoginVerification>) | undefined; store: Store; lease: WriterLease | undefined },
  ) {
    this.piSessionId = input.sessionId;
    this.requestSignature = input.requestSignature;
    this.sessionKey = sessionKeyInit;
    this.getStderr = getStderr;
    this.nativeSearchEnabled = input.nativeSearch === true;
    this.onNativeSearch = input.onNativeSearch;
    this.declaredNames = new Set(input.tools.map((tool) => tool.name));
    this.incarnationRoot = extra.incarnationRoot;
    this.vibeHome = extra.vibeHome;
    this.verifyLogin = extra.verifyLogin;
    this.store = extra.store;
    this.lease = extra.lease;
  }

  static async open(input: OpenInput): Promise<CliProcess> {
    // Capture the initiating retention surface synchronously, before any
    // await can let a session switch or reload replace it.
    const retentionCapture = captureRetentionSurface(input);
    // Setup-scoped abort: do not pass input.signal directly to spawnVibeAcp,
    // where process-manager would listen for the entire parked lifetime.
    const setupAbort = new AbortController();
    const forwardSetupAbort = () => setupAbort.abort();
    if (input.signal) {
      if (input.signal.aborted) setupAbort.abort();
      else input.signal.addEventListener("abort", forwardSetupAbort, { once: true });
    }
    try {
      return await CliProcess.openSetup(input, setupAbort.signal, retentionCapture);
    } finally {
      if (input.signal) input.signal.removeEventListener("abort", forwardSetupAbort);
    }
  }

  private static async openSetup(
    input: OpenInput,
    setupSignal: AbortSignal,
    retentionCapture: RetentionSurfaceCapture,
  ): Promise<CliProcess> {
    const piSessionId = input.sessionId;
    const acpKey = randomUUID();
    // Provision the private per-incarnation store first: its payload root
    // is this process's VIBE_HOME and survives exit (retention.mjs).
    const store = provisionStore(acpKey);
    const incarnationRoot = store.root;
    const vibeHome = store.root;
    const workspace = join(vibeHome, "workspace");
    input.signal?.throwIfAborted();
    // Writer lease before any writer can start; held through observed
    // child exit and final login verification in retire().
    const held = holdWriterLease(store, "vibe-acp");
    if (held.state !== "held") {
      throw new Error(
        held.state === "busy"
          ? "mistral-vibe incarnation store is busy; refusing to start a writer"
          : `mistral-vibe incarnation store is unsafe (${held.reason}); refusing to start a writer`,
      );
    }
    const lease = held.lease;
    const releaseLease = (): void => {
      try {
        lease.release();
      } catch {
        /* release is idempotent; an unproven release stays protected */
      }
    };

    let verifyLogin: (() => Promise<LoginVerification>) | undefined;
    let toolsPath: string | undefined;
    let mcpServer: AcpMcpServerStdio | undefined;

    try {
      // 1-3: stage the private home, link the login, stage the tool schema.
      await stageSessionVibeHome({
        sessionId: piSessionId,
        systemPrompt: input.systemPrompt,
        hasTools: input.tools.length > 0,
        activeModel: input.modelId,
        autoCompactThreshold: input.autoCompactThreshold,
        vibeHome,
        toolNames: input.tools.map((t) => t.name),
        nativeSearch: input.nativeSearch,
      });
      verifyLogin = await linkHostLogin(vibeHome);
      if (input.tools.length > 0) {
        toolsPath = writeToolSchema(piSessionId, input.tools, join(runtimeDir(), `tools-${acpKey}.json`));
        mcpServer = sessionMcpServer({
          toolsPath,
          socketPath: input.handoffSocket,
          sessionId: acpKey,
          secretPath: handoffSecretFile(),
        });
      }
    } catch (error) {
      // No writer ever started: back the claim out and retain the
      // provisioned payload (empty or adapter-staged) for the owner.
      releaseLease();
      throw error;
    }

    let proc: ChildProcess;
    try {
      input.signal?.throwIfAborted();
      proc = spawnVibeAcp({
        cwd: workspace,
        vibeHome,
        signal: setupSignal,
        nativeSearch: input.nativeSearch,
      });
    } catch (error) {
      releaseLease();
      throw error;
    }
    const getStderr = captureStderr(proc);

    let instance: CliProcess | undefined;
    // Vibe advertises during session/new, before the instance exists, and
    // again whenever its commands or skills change.
    let commandNames: VibeCommandNames;
    const client = new AcpClient(proc, {
      onUpdate(update, params) {
        if (params?.sessionId && instance?.acpSessionId && params.sessionId !== instance.acpSessionId) return;
        if (update?.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
          commandNames = new Set(
            update.availableCommands
              .map((command: any) => command?.name)
              .filter((name: unknown): name is string => typeof name === "string")
              .map((name: string) => name.toLowerCase()),
          );
          if (instance) instance.vibeCommandNames = commandNames;
        }
        // Track toolCallId -> toolName/input for the permission boundary.
        if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") {
          const callId =
            update.toolCallId ?? update.id ?? update.callId;
          const name =
            update._meta?.tool_name ?? update.rawInput?.tool_name ?? update.tool_name;
          if (typeof callId === "string" && callId) {
            instance?.noteToolFrame(callId, name, update.rawInput ?? update.input, update._meta);
          }
        }
        instance?.routeUpdate(update);
      },
      onPermissionRequest(params) {
        return instance?.decidePermission(params) ?? { outcome: "denied" as const };
      },
      onRetrying(params) {
        instance?.handleRetryNotice(params);
      },
      onDiagnostic() {},
    });

    try {
      // 7: initialize.
      const initialized = await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: CLIENT_CAPABILITIES,
        clientInfo: CLIENT_INFO,
      }, { signal: input.signal });
      const agentVersion =
        typeof initialized?.agentInfo?.version === "string"
          ? initialized.agentInfo.version
          : "unknown";
      const agentName =
        typeof initialized?.agentInfo?.name === "string"
          ? initialized.agentInfo.name
          : "vibe-acp";
      recordStatus({
        agentVersion,
        agentName,
        usageNotice:
          classifyPromptUsageFormat(agentVersion) === "unknown"
            ? unqualifiedUsageVersionDisclosure(agentVersion).message
            : undefined,
      });

      // 8: session/new.
      const opened = await client.request("session/new", {
        cwd: workspace,
        mcpServers: mcpServer ? [mcpServer] : [],
        // The staged agent profile already restricts the tool surface; never
        // ask the transport to disable its built-ins (it cannot honor it).
      }, { signal: input.signal });
      const acpSessionId = String(opened?.sessionId ?? "");
      if (!acpSessionId) throw new Error("vibe-acp session/new returned no sessionId");
      // Record the vendor-session join immediately after ID allocation,
      // before identity/config checks. Capture never aborts setup; a gap
      // only leaves the files protected as unmapped. The vendor id is
      // validated with the descriptor before any append, and the join
      // owner is the proven journal session captured when this open
      // started, never the pool key and never whatever session is active
      // now: if the initiating surface/manager is no longer active
      // (a switch to another session, or a same-ID reload, during
      // `session/new`), the join is refused and surfaced as unmapped
      // instead of being written into the new session's journal. Core's
      // `recordVendorSession` additionally re-checks the captured
      // manager's current session id against the captured owner.
      {
        const retentionPi = retentionCapture.surface;
        const staleInitiatingSurface =
          retentionPi !== undefined &&
          // Explicit or not, the surface must still be the active one: a
          // switch or same-ID reload installs a new surface object, and
          // pi.appendEntry writes to whichever session is current.
          (activeRetentionPi !== retentionPi ||
            (retentionCapture.manager !== undefined &&
              retentionPi.sessionManager !== retentionCapture.manager));
        if (!retentionDescriptor.validateId(acpSessionId)) {
          surfaceUnmappedVendorSession("invalid vendor session id");
        } else if (!retentionPi) {
          surfaceUnmappedVendorSession("no journal surface bound");
        } else if (!retentionCapture.owner) {
          surfaceUnmappedVendorSession("no proven journal owner");
        } else if (staleInitiatingSurface) {
          surfaceUnmappedVendorSession("initiating session superseded during setup");
        } else {
          const join: VendorSessionJoin = {
            provider: RETENTION_PROVIDER,
            piSessionId: retentionCapture.owner,
            storeRef: store.storeRef,
            layout: RETENTION_LAYOUT,
            vendorConversationId: acpSessionId,
            parentVendorConversationId: null,
            vendorVersion:
              agentVersion !== "unknown" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(agentVersion)
                ? agentVersion
                : null,
            at: Date.now(),
          };
          try {
            const result = recordVendorSession(retentionPi, join);
            if (result.coverage.journal === "failed") {
              surfaceUnmappedVendorSession(result.reason ?? "join not recorded");
            }
          } catch {
            surfaceUnmappedVendorSession("join append threw");
          }
        }
      }
      let verifiedScope: VibeCatalogScope | undefined = input.attestedScope ? { ...input.attestedScope } : undefined;
      if (input.verifyIdentityScope) {
        let identity: unknown;
        try {
          identity = await client.request("_identity/read", { sessionId: acpSessionId }, { signal: input.signal });
        } catch (err) {
          if (input.signal?.aborted) throw err;
          throw new VibeScopeVerificationError("unverified", {
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        const attested = scopeFromIdentityPayload(identity, input.verifyIdentityScope.endpoint);
        if (!attested) {
          throw new VibeScopeVerificationError("unverified", {
            detail: "identity response did not include an account id",
          });
        }
        if (!scopesEqual(attested, input.verifyIdentityScope)) {
          throw new VibeScopeVerificationError("mismatch", { attestedScope: attested });
        }
        verifiedScope = attested;
        input.onIdentityVerified?.(attested);
      }
      const configOptions: any[] = Array.isArray(opened?.configOptions)
        ? opened.configOptions
        : [];
      let currentConfigOptions: any[] = configOptions;
      let lastKnownOptions: any[] = configOptions;
      let settledConfigOptions: any[] | undefined = undefined;

      const findOption = (id: string) =>
        lastKnownOptions.find((option) => option?.id === id);
      const setConfig = async (configId: string, value: string) => {
        settledConfigOptions = undefined;
        const answered = await client.request("session/set_config_option", {
          sessionId: acpSessionId,
          configId,
          value,
        }, { signal: input.signal });
        if (Array.isArray(answered?.configOptions)) {
          lastKnownOptions = answered.configOptions;
          settledConfigOptions = answered.configOptions;
          currentConfigOptions = answered.configOptions;
        }
      };

      // 9: approval mode and agent. Track observations for settled proof.
      // Vibe 3.1.5: session/set_mode("ask") returns {} (SetSessionModeResponse
      // in vibe/acp/agent.py:1132-1140), while every set_config_option
      // returns configOptions including mode (vibe/acp/agent.py:1797-1808).
      // An empty set_mode response is therefore legitimate; settled proof
      // comes from the final configOptions below.
      const modes = opened?.modes;
      const availableModes: any[] = Array.isArray(modes?.availableModes)
        ? modes.availableModes
        : Array.isArray(opened?.availableModes)
          ? opened.availableModes
          : [];
      const currentModeId =
        (typeof modes?.currentModeId === "string" ? modes.currentModeId : undefined) ??
        (typeof opened?.currentModeId === "string" ? opened.currentModeId : undefined);
      if (availableModes.length > 0) {
        const offersAsk = availableModes.some(
          (mode) => mode?.id === "ask" || mode === "ask",
        );
        if (!offersAsk) {
          throw new Error('vibe-acp does not offer approval mode "ask"');
        }
      }
      if (currentModeId !== "ask" || (availableModes.length > 0 && currentModeId !== "ask")) {
        settledConfigOptions = undefined;
        const modeResponse = await client.request("session/set_mode", {
          sessionId: acpSessionId,
          modeId: "ask",
        }, { signal: input.signal });
        const responseMode =
          (typeof modeResponse?.modes?.currentModeId === "string" ? modeResponse.modes.currentModeId : undefined) ??
          (typeof modeResponse?.currentModeId === "string" ? modeResponse.currentModeId : undefined) ??
          (typeof modeResponse?.modeId === "string" ? modeResponse.modeId : undefined) ??
          (typeof modeResponse?.modes?.modeId === "string" ? modeResponse.modes.modeId : undefined);
        if (responseMode !== undefined && responseMode !== "ask") {
          throw new Error(
            `vibe-acp did not adopt approval mode "ask" (readback ${JSON.stringify(responseMode ?? "missing")})`,
          );
        }
      }
      {
        const modeOption = findOption("mode");
        if (modeOption && modeOption.currentValue !== "ask") {
          await setConfig("mode", "ask");
        }
      }
      {
        const agentOption = findOption("agent");
        if (agentOption && agentOption.currentValue !== "pi") {
          await setConfig("agent", "pi");
        }
      }

      // 11: the requested model, preserving AcpRpcError provenance.
      try {
        await setConfig("model", input.modelId);
      } catch (error) {
        if (error instanceof AcpRpcError) {
          throw new AcpRpcError(`vibe-acp refused model ${input.modelId}: ${sanitizeUntrustedDiagnostic(error.message)}`, { code: error.code, data: error.data, method: error.method });
        }
        throw new Error(
          `vibe-acp refused model ${input.modelId}: ${sanitizeUntrustedDiagnostic(error instanceof Error ? error.message : String(error))}`,
          { cause: error },
        );
      }

      // 12: the requested effort.
      if (input.effort !== undefined) {
        try {
          await setConfig("thinking", input.effort);
        } catch (error) {
          if (error instanceof AcpRpcError) {
            throw new AcpRpcError(`vibe-acp refused thinking level ${input.effort}: ${sanitizeUntrustedDiagnostic(error.message)}`, { code: error.code, data: error.data, method: error.method });
          }
          throw new Error(
            `vibe-acp refused thinking level ${input.effort}: ${sanitizeUntrustedDiagnostic(error instanceof Error ? error.message : String(error))}`,
            { cause: error },
          );
        }
      }

      // FINAL SETTLED VERIFICATION after ALL set_mode / set_config_option
      // calls (model and thinking included). Required selectors must EXIST
      // with the requested values; absence is never confirmation.
      if (settledConfigOptions === undefined) {
        throw new Error("vibe-acp did not return a fresh post-write configOptions snapshot");
      }
      const settledSnapshot: any[] = settledConfigOptions as any[];
      const settledModeOption = settledSnapshot.find((option: any) => option?.id === "mode");
      if (!settledModeOption || settledModeOption.currentValue !== "ask") {
        throw new Error(
          `vibe-acp did not confirm approval mode "ask" (readback ${JSON.stringify(settledModeOption?.currentValue ?? "missing")})`,
        );
      }
      const settledAgentOption = settledSnapshot.find((option: any) => option?.id === "agent");
      if (!settledAgentOption || settledAgentOption.currentValue !== "pi") {
        throw new Error(
          `vibe-acp did not adopt the pi agent (readback ${JSON.stringify(settledAgentOption?.currentValue ?? "missing")})`,
        );
      }
      const settledModelOption = settledSnapshot.find(
        (option: any) => option?.id === "model",
      ) as any;
      if (!settledModelOption || settledModelOption.currentValue !== input.modelId) {
        throw new Error(
          `vibe-acp did not confirm model ${input.modelId} (readback ${JSON.stringify(settledModelOption?.currentValue ?? "missing")})`,
        );
      }
      if (input.effort !== undefined) {
        const settledThinkingOption = settledSnapshot.find(
          (option: any) => option?.id === "thinking",
        ) as any;
        if (!settledThinkingOption || settledThinkingOption.currentValue !== input.effort) {
          throw new Error(
            `vibe-acp did not confirm thinking level ${input.effort} (readback ${JSON.stringify(settledThinkingOption?.currentValue ?? "missing")})`,
          );
        }
        if (Array.isArray(settledThinkingOption.options) && settledThinkingOption.options.length > 0) {
          const offered: string[] = settledThinkingOption.options
            .map((option: any) => option?.value)
            .filter((value: unknown): value is string => typeof value === "string");
          if (!offered.includes(input.effort)) {
            throw new Error(
              `vibe-acp did not confirm thinking level ${input.effort} (readback ${JSON.stringify(settledThinkingOption.currentValue ?? "missing")})`,
            );
          }
        }
      }

      currentConfigOptions = settledSnapshot;

      // Record the offered models only after model (and thinking)
      // selection: a cold session/new may list only built-ins, while
      // selecting a model can fetch the full remote catalog. Status only;
      // the catalog itself lives in Pi's model store, never a private cache.
      recordStatus({
        offeredModels: modelOptionsFromConfigOptions(currentConfigOptions).map((m) => m.id),
        configured: { model: input.modelId, effort: input.effort ?? "unset" },
      });

      // 13: the linked credential is still intact by metadata only.
      if (verifyLogin) await verifyLogin();
      input.signal?.throwIfAborted();
      if (proc.signalCode) {
        throw new VibeProcessExitError({ code: proc.exitCode, signal: proc.signalCode, stderr: getStderr() });
      }
      if (proc.exitCode !== null) {
        throw new VibeProcessExitError({ code: proc.exitCode, signal: proc.signalCode ?? null, stderr: getStderr() });
      }

      instance = new CliProcess(proc, client, input, toolsPath, acpKey, getStderr, { incarnationRoot, vibeHome, verifyLogin, store, lease });
      instance.agentVersion = agentVersion;
      instance.attestedScope = verifiedScope ? { ...verifiedScope } : undefined;
      instance.acpSessionId = acpSessionId;
      instance.vibeCommandNames = commandNames;
      if (instance.nativeSearchEnabled) {
        instance.nativeSearchWatcher = watchNativeSearch((entry) => {
          instance?.onNativeSearch?.(entry);
        });
      }
      live.add(instance);
      parked.set(piSessionId, instance);
      if (mcpServer) {
        registerHandoffTarget(
          acpKey,
          instance,
          input.tools.map((tool) => tool.name),
        );
      }
      recordStatus({ loginLinked: true });
      proc.once("exit", (code, signal) => instance?.handleExit(code, signal));
      return instance;
    } catch (error) {
      try {
        client.dispose();
      } catch {
        /* already disposed */
      }
      // A process that already exited on its own crashed during setup:
      // unknown exit keeps the claim for reconciliation (design section
      // 6.3 crash rule), whatever the login link now looks like.
      const alreadyExited = proc.exitCode !== null || proc.signalCode !== null;
      await forceKillProcess(proc);
      if (!alreadyExited && verifyLogin) {
        // Final checkpoint after observed exit: only a verified adapter
        // link may be removed, and only then is the claim released. A
        // fault or uncertain checkpoint keeps both claim and link.
        let verified = false;
        try {
          await verifyLogin();
          verified = true;
        } catch {
          verified = false;
        }
        if (verified) {
          unlinkLoginLink(vibeHome);
          releaseLease();
        }
      }
      throw error;
    }
  }

  get alive(): boolean {
    return !this.retired && this.exitCode === null && this.exitSignal === null;
  }

  get hasPendingHandoffs(): boolean {
    return this.pending.size > 0;
  }

  get turnInFlight(): boolean {
    return this.promptInFlight;
  }

  /** Acknowledged prefix under the name the provider checks. */
  get ackedHistory(): { length: number; hash: string } | undefined {
    return this.piHistory;
  }

  set ackedHistory(value: { length: number; hash: string } | undefined) {
    this.piHistory = value;
  }

  stderr(): string {
    return this.getStderr();
  }

  async verifyLoginLink(): Promise<LoginVerification | undefined> {
    return this.verifyLogin ? await this.verifyLogin() : undefined;
  }

  /** This incarnation's retention store identity (opaque comparison key). */
  get storeRef(): string {
    return this.store.storeRef;
  }

  private releaseLease(): void {
    if (!this.lease) return;
    const lease = this.lease;
    this.lease = undefined;
    try {
      const result = lease.release();
      if (result.state === "unsafe") {
        recordStatus({
          lastError: "writer lease was not released; the store claim is retained for reconciliation",
        });
      }
    } catch {
      /* already released */
    }
  }

  noteToolName(toolCallId: string, toolName: string): void {
    this.toolNamesByCallId.set(toolCallId, toolName);
  }

  noteToolFrame(
    toolCallId: string,
    toolName: unknown,
    input: unknown,
    meta: unknown,
  ): void {
    if (typeof toolName === "string" && toolName) {
      this.toolNamesByCallId.set(toolCallId, toolName);
    }
    if (input !== undefined) this.toolInputsByCallId.set(toolCallId, input);
    if (meta !== undefined) this.toolMetaByCallId.set(toolCallId, meta);
  }

  markCompactionTainted(): void {
    this.compactionTainted = true;
  }

  pendingHandoffIds(): string[] {
    return this.surfacedIds.size > 0
      ? [...this.surfacedIds]
      : [...this.pending.keys()];
  }

  canContinueHandoff(ids: string[]): boolean {
    return (
      ids.length > 0 &&
      ids.length === this.surfacedIds.size &&
      ids.every((id) => this.surfacedIds.has(id) && this.pending.has(id))
    );
  }

  decidePermission(params: any): { outcome: "allowed" | "denied" } {
    // Once Vibe started its own compaction the turn is being stopped: nothing
    // more runs on it, including server-side native search.
    if (this.retired || this.compactionTainted) return { outcome: "denied" };
    const toolCall = params?.toolCall ?? {};
    const callId: string | undefined =
      typeof toolCall.toolCallId === "string"
        ? toolCall.toolCallId
        : typeof params?.toolCallId === "string"
          ? params.toolCallId
          : undefined;
    // Declared Pi tools accept the identifier-only wire shape stock Vibe
    // 3.1.5 can send (a ToolCallUpdate carrying only the tool_call_id):
    // the call id itself names the declared tool. Native web search uses
    // the strict lookup below and must never fall back to the call id,
    // or an identifier-only frame could spoof a web tool.
    const piToolName =
      (callId ? this.toolNamesByCallId.get(callId) : undefined) ??
      toolCall._meta?.tool_name ??
      toolCall.toolCallId;
    if (isAuthorizedPiTool(piToolName, this.declaredNames)) {
      return { outcome: "allowed" };
    }
    if (this.nativeSearchEnabled) {
      const observedName =
        (callId ? this.toolNamesByCallId.get(callId) : undefined) ??
        toolCall._meta?.tool_name;
      const observedInput =
        (callId ? this.toolInputsByCallId.get(callId) : undefined) ??
        toolCall.rawInput ??
        toolCall.input;
      const observedMeta =
        (callId ? this.toolMetaByCallId.get(callId) : undefined) ??
        toolCall._meta;
      if (
        isAuthorizedNativeSearchTool(observedName) &&
        isValidNativeSearchInput(observedName, observedInput, observedMeta)
      ) {
        return { outcome: "allowed" };
      }
    }
    return { outcome: "denied" };
  }

  attach(sink: EpisodeSink): void {
    this.sink = sink;
    while (this.sink === sink && this.handoffs.length > 0) {
      const call = this.handoffs.shift()!;
      this.surfacedIds.add(call.piCallId);
      sink.onHandoffCall(call);
    }
  }

  detach(): void {
    this.sink = undefined;
  }

  private routeUpdate(update: any): void {
    if (!this.retired) {
      this.nativeSearchWatcher?.handleUpdate(update, this.acpSessionId);
    }
    this.sink?.onUpdate(update);
  }

  /** Broker callback: a Pi tool call is blocked and waiting for Pi. */
  onHandoffCall(invocation: HandoffInvocation): void {
    if (!this.alive || !this.promptInFlight) {
      invocation.respond({
        content: [{ type: "text", text: "Pi is not accepting tool calls; tool not executed" }],
        isError: true,
      });
      return;
    }
    this.pending.set(invocation.piCallId, invocation);
    if (this.sink) {
      this.surfacedIds.add(invocation.piCallId);
      this.sink.onHandoffCall(invocation);
    } else this.handoffs.push(invocation);
  }

  /**
   * Answer blocked MCP calls with Pi's tool results. Whole-batch: nothing is
   * delivered unless every id matches a pending call exactly.
   */
  deliverToolResults(
    results: Array<{ id: string; result: HandoffResult }>,
    recordFact?: (event: string, data: unknown) => unknown,
  ): boolean {
    const expected =
      this.surfacedIds.size > 0
        ? this.surfacedIds
        : new Set(this.pending.keys());
    if (results.length === 0 || results.length !== expected.size) return false;
    if (!results.every(({ id }) => expected.has(id) && this.pending.has(id))) return false;
    for (const { id, result } of results) {
      const call = this.pending.get(id);
      if (!call) return false;
      this.pending.delete(id);
      this.surfacedIds.delete(id);
      call.respond(result);
    }
    // The same ACP prompt now continues under Pi's continuation stream: its
    // initiation-pinned recorder owns retry facts from here on, not the
    // finished first episode's.
    if (recordFact && this.promptInFlight) this.retryRecordFact = recordFact;
    return true;
  }

  sendPrompt(
    blocks: PromptBlock[],
    recordFact?: (event: string, data: unknown) => unknown,
  ): void {
    if (this.promptInFlight) {
      throw new Error("vibe-acp session already has a prompt in flight");
    }
    assertNoVibeInvocations(blocks, this.vibeCommandNames);
    this.promptInFlight = true;
    // The recorder pinned at this prompt's initiation owns its retry
    // facts. A caller that supplies none (direct open-then-prompt use)
    // falls back to the recorder the process was opened with. The
    // per-prompt recorder is cleared when the prompt settles.
    this.retryRecordFact = recordFact ?? this.input.recordFact;
    const promptStartUsage = this.usageWatermark.current();
    this.client
      .request("session/prompt", {
        sessionId: this.acpSessionId,
        prompt: blocks,
      })
      .then((result: AcpPromptResult) => {
        this.promptInFlight = false;
        this.retryRecordFact = undefined;
        if (this.retired) return;
        // The terminal stays exactly as reported (true wire counters); the
        // bridge owns lifting a per-turn shape into session-cumulative space.
        this.sink?.onPromptResult(result ?? {}, promptStartUsage);
      })
      .catch((error: unknown) => {
        this.promptInFlight = false;
        this.retryRecordFact = undefined;
        if (this.retired) return;
        this.sink?.onFatal(error);
      });
  }

  private handleRetryNotice(params: unknown): void {
    if (!this.alive) return;
    // Only the in-flight prompt's initiation-pinned recorder may record:
    // the pin itself refuses a moved branch or replaced session, instead
    // of comparing session id strings at receipt time.
    if (!this.promptInFlight) return;
    const record =
      typeof params === "object" && params !== null && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : undefined;
    const wireSession = record?.sessionId;
    if (typeof wireSession === "string" && wireSession.length > 0 && wireSession !== this.acpSessionId) return;
    if (record?.sessionId !== undefined && (typeof wireSession !== "string" || wireSession.length === 0)) return;
    const ref = this.retryRecordFact;
    if (!ref) return;
    try {
      const endpoint = this.attestedScope?.endpoint ?? this.input.endpoint ?? DEFAULT_MISTRAL_API_BASE;
      const scopeKey = `${endpoint}|${this.attestedScope ? vibeScopeDigest(this.attestedScope) : "unverified"}`;
      if (this.retryScopeKey !== scopeKey || !this.retryScopeRef) {
        this.retryScopeKey = scopeKey;
        this.retryScopeRef = vibeScopeRef();
      }
      const verified = this.attestedScope !== undefined;
      const lane = {
        selector: null,
        scopeRef: this.retryScopeRef,
        binding: verified ? ("verified" as const) : ("unverified" as const),
        bindingBasis: verified ? ("same-session" as const) : ("none" as const),
      };
      const result = ref("pi.provider.retry", retryNoticeFact(params, { lane }));
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        (result as Promise<unknown>).catch(() => {});
      }
    } catch {
      /* a fact-recording fault must not break ACP notifications */
    }
  }

  cancel(): void {
    if (!this.alive) return;
    try {
      this.client.notify("session/cancel", { sessionId: this.acpSessionId });
    } catch {
      /* the process is already gone; exit handling owns the message */
    }
    this.nativeSearchWatcher?.flushIncomplete(this.acpSessionId, "cancelled");
  }

  /** Raw account and identity replies on this exact live connection. */
  async readAllowanceSnapshot(options?: { signal?: AbortSignal }): Promise<{ account: unknown; identity: unknown }> {
    // Session-scoped account reads: the official server keys these to the ACP session.
    const opAbort = new AbortController();
    this.statusControllers.add(opAbort);
    const forwardAbort = () => opAbort.abort();
    if (options?.signal) {
      if (options.signal.aborted) opAbort.abort();
      else options.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const accountReq = this.client.request("_account/read", { sessionId: this.acpSessionId }, { signal: opAbort.signal });
    const identityReq = this.client.request("_identity/read", { sessionId: this.acpSessionId }, { signal: opAbort.signal });
    accountReq.catch(() => {});
    identityReq.catch(() => {});
    const accountRead = accountReq.then(
      (value) => ({ ok: true as const, value }),
      (error) => {
        // A failed account read owns the result; abort its identity sibling.
        opAbort.abort();
        return { ok: false as const, error };
      },
    );
    const identityRead = identityReq.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    try {
      const [accountResult, identityResult] = await Promise.all([accountRead, identityRead]);
      if (!accountResult.ok) throw accountResult.error;
      if (!identityResult.ok) {
        if (options?.signal?.aborted) throw identityResult.error;
        return { account: accountResult.value, identity: undefined };
      }
      return { account: accountResult.value, identity: identityResult.value };
    } finally {
      opAbort.abort();
      this.statusControllers.delete(opAbort);
      if (options?.signal) options.signal.removeEventListener("abort", forwardAbort);
    }
  }

  /** Read account and identity on this live connection. */
  async readAccountStatus(options?: { signal?: AbortSignal }): Promise<VibeAccountInfo> {
    const snapshot = await this.readAllowanceSnapshot(options);
    const info = parseAccountInfo(snapshot.account, snapshot.identity);
    recordStatus({ account: info });
    return info;
  }

  async readIdentity(options?: { signal?: AbortSignal }): Promise<unknown> {
    const opAbort = new AbortController();
    this.statusControllers.add(opAbort);
    const forwardAbort = () => opAbort.abort();
    if (options?.signal) {
      if (options.signal.aborted) opAbort.abort();
      else options.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    try {
      return await this.client.request("_identity/read", { sessionId: this.acpSessionId }, { signal: opAbort.signal });
    } finally {
      opAbort.abort();
      this.statusControllers.delete(opAbort);
      if (options?.signal) options.signal.removeEventListener("abort", forwardAbort);
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitCode = code;
    this.exitSignal = signal;
    if (!this.retired) this.unexpectedExit = true;
    for (const controller of this.statusControllers) {
      try { controller.abort(); } catch { /* already settled */ }
    }
    this.statusControllers.clear();
    try {
      (this.client as unknown as { dispose?: (r?: string) => void }).dispose?.(
        "vibe-acp exited",
      );
    } catch {
      /* already disposed */
    }
    live.delete(this);
    unregisterHandoffTarget(this.sessionKey);
    if (parked.get(this.piSessionId) === this) parked.delete(this.piSessionId);
    if (this.retired) return;
    this.nativeSearchWatcher?.flushIncomplete(this.acpSessionId, "failed");
    for (const [, call] of this.pending) {
      call.respond({
        content: [{ type: "text", text: "vibe-acp exited before Pi answered this tool call" }],
        isError: true,
      });
    }
    this.pending.clear();
    this.surfacedIds.clear();
    if (this.sink) {
      this.sink.onClose(code, signal);
    } else {
      unexpectedParkedExits.set(this.piSessionId, { code, signal, stderr: this.stderr() });
      void this.retire(["exit"]);
    }
  }

  async retire(reasons: string[] = []): Promise<void> {
    if (this.retiring) return this.retiring;
    const retiring = (async () => {
      this.retired = true;
      this.nativeSearchWatcher?.flushIncomplete(this.acpSessionId, "cancelled");
      recordStatus({ lastRetirement: reasons });
      live.delete(this);
      if (parked.get(this.piSessionId) === this) parked.delete(this.piSessionId);
      unregisterHandoffTarget(this.sessionKey);
      for (const controller of this.statusControllers) {
        try { controller.abort(); } catch { /* already settled */ }
      }
      this.statusControllers.clear();
      try {
        (this.client as unknown as { dispose?: (r?: string) => void }).dispose?.(
          "vibe-acp tether session retired",
        );
      } catch {
        /* already disposed */
      }
      // Observe the child exit before answering blocked MCP calls: a
      // retired session must never deliver a tool result (strict spill
      // refusal relies on this), and answering first could let the old
      // child log a result after retirement was decided. An exit already
      // observed before this teardown began was not ours: it is unknown /
      // crash exit and keeps the claim (design section 6.3 crash rule).
      const alreadyExited =
        this.proc.exitCode !== null || this.proc.signalCode !== null;
      await forceKillProcess(this.proc);
      for (const [, call] of this.pending) {
        call.respond({
          content: [
            {
              type: "text",
              text: "Pi tether retired the session before answering this tool call",
            },
          ],
          isError: true,
        });
      }
      this.pending.clear();
      this.surfacedIds.clear();
      // Final checkpoint after observed exit, on every started path.
      // Release happens only on a clean, verified teardown: an unexpected
      // exit (crash/abrupt), a login fault, or an unverifiable checkpoint
      // retains claim and link for explicit reconciliation.
      let loginOk = false;
      if (this.verifyLogin) {
        try {
          await this.verifyLogin();
          loginOk = true;
        } catch (error) {
          recordStatus({ lastError: error instanceof Error ? error.message : String(error) });
        }
      }
      const cleanTeardown = !alreadyExited && !this.unexpectedExit;
      if (!cleanTeardown && loginOk) {
        recordStatus({
          lastError: "writer lease retained for reconciliation after abrupt vibe-acp exit",
        });
      }
      if (cleanTeardown && loginOk) {
        // Vendor files survive retire/exit; only the adapter-created login
        // link is removed (after observed exit and verification), and the
        // writer lease is released last.
        unlinkLoginLink(this.vibeHome);
        this.releaseLease();
      }
    })();
    this.retiring = retiring;
    pendingRetires.add(retiring);
    void retiring.finally(() => pendingRetires.delete(retiring));
    return retiring;
  }
}

function pickString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function pickNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function pickBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

/**
 * Merge the account and identity replies into one readout. Identity fields
 * (account id/email/names, workspace and organization ids and names) and
 * key preview material are stripped here at ingress by allowlist: they
 * never enter the returned object.
 */
export function parseAccountInfo(account: any, identity: any): VibeAccountInfo {
  const plan = account?.plan ?? identity?.plan ?? {};
  const planOffer = account?.plan_offer ?? account?.planOffer ?? identity?.plan_offer ?? identity?.planOffer ?? {};
  const apiKey = account?.api_key ?? account?.apiKey ?? identity?.api_key ?? identity?.apiKey ?? {};
  const budget = account?.budget ?? identity?.budget ?? {};
  return {
    planName: pickString(plan?.name, plan?.title, account?.planName, account?.plan_name, identity?.planName),
    planTitle: pickString(plan?.title, account?.planTitle, account?.plan_title, identity?.planTitle),
    planKind: pickString(plan?.kind, account?.planKind, account?.plan_kind, identity?.planKind),
    planOfferKind: pickString(
      planOffer?.kind,
      account?.planOfferKind,
      account?.plan_offer_kind,
      identity?.planOfferKind,
    ),
    status: pickString(account?.status, identity?.status),
    usagePercentage: pickNumber(
      budget?.usagePercentage,
      budget?.usage_percentage,
      account?.usagePercentage,
      account?.usage_percentage,
    ),
    resetAt: pickString(budget?.resetAt, budget?.reset_at, account?.resetAt, account?.reset_at),
    paygEnabled: pickBoolean(
      budget?.paygEnabled,
      budget?.payg_enabled,
      account?.paygEnabled,
      account?.payg_enabled,
    ),
    keyScope: pickString(
      account?.keyScope,
      account?.key_scope,
      apiKey?.scope,
      apiKey?.keyScope,
      apiKey?.key_scope,
      identity?.keyScope,
      identity?.key_scope,
    ),
    accessScope: pickString(
      account?.accessScope,
      account?.access_scope,
      apiKey?.access_scope,
      apiKey?.accessScope,
      identity?.accessScope,
      identity?.access_scope,
    ),
  };
}

export interface VibeAccountSnapshot {
  account: unknown;
  identity: unknown;
}

async function readAccountSnapshotOnAcpClient(
  client: AcpClient,
  options: { cwd: string; signal?: AbortSignal; onConfigOptions?: (configOptions: unknown) => void },
): Promise<VibeAccountSnapshot> {
  let probeSessionId: string | undefined;
  try {
    const opened = await client.request(
      "session/new",
      { cwd: options.cwd, mcpServers: [] },
      { signal: options.signal },
    );
    if (opened?.configOptions !== undefined) {
      options.onConfigOptions?.(opened.configOptions);
    }
    if (typeof opened?.sessionId === "string" && opened.sessionId.length > 0) {
      probeSessionId = opened.sessionId;
    }
  } catch (error) {
    if (!(error instanceof AcpRpcError && error.code === -32601)) throw error;
  }
  const readParams = probeSessionId ? { sessionId: probeSessionId } : {};
  const opAbort = new AbortController();
  const forwardAbort = () => opAbort.abort();
  if (options.signal) {
    if (options.signal.aborted) opAbort.abort();
    else options.signal.addEventListener("abort", forwardAbort, { once: true });
  }
  try {
    const accountReq = client.request("_account/read", readParams, { signal: opAbort.signal });
    const identityReq = client.request("_identity/read", readParams, { signal: opAbort.signal });
    const accountRead = accountReq.then(
      (value) => ({ ok: true as const, value }),
      (error) => {
        opAbort.abort();
        return { ok: false as const, error };
      },
    );
    const identityRead = identityReq.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    const [accountResult, identityResult] = await Promise.all([accountRead, identityRead]);
    if (!accountResult.ok) throw accountResult.error;
    if (!identityResult.ok) {
      if (options.signal?.aborted) throw identityResult.error;
      return { account: accountResult.value, identity: undefined };
    }
    return { account: accountResult.value, identity: identityResult.value };
  } finally {
    opAbort.abort();
    if (options.signal) options.signal.removeEventListener("abort", forwardAbort);
  }
}

/**
 * Read account and identity on an open ACP client: open a session (when
 * supported) and read both, returning the merged metadata. Records nothing
 * and touches no login state; callers own those decisions.
 */
export async function readAccountOnAcpClient(
  client: AcpClient,
  options: { cwd: string; signal?: AbortSignal; onConfigOptions?: (configOptions: unknown) => void },
): Promise<VibeAccountInfo> {
  const snapshot = await readAccountSnapshotOnAcpClient(client, options);
  return parseAccountInfo(snapshot.account, snapshot.identity);
}

async function withAccountProbe<T>(
  options: { signal?: AbortSignal; sourceVibeHome?: string } | undefined,
  read: (client: AcpClient, probeHome: string, signal?: AbortSignal) => Promise<T>,
  afterRead?: () => void,
): Promise<T> {
  // Sessionless account checks have no conversation to trace or learn, so
  // they share one fixed, persistent probe store under the private root
  // (Tether Core, 2026-12-15) instead of a new incarnation per check: it is
  // claimed by the same writer lease and never deleted by the tether.
  const probeStore = provisionStore(PROBE_INCARNATION_ID);
  const probeHome = probeStore.root;
  let verifyLogin: (() => Promise<unknown>) | undefined;
  let lease: WriterLease | undefined;
  let proc: ChildProcess | undefined;
  let client: AcpClient | undefined;
  let loginFaulted = false;
  let result: T;
  let primaryError: unknown;
  let hasPrimaryError = false;
  let postExitFault: unknown;
  try {
    options?.signal?.throwIfAborted();
    // Login safety before the writer lease: `assertLoginSafe` is a pure
    // check of the already-recorded global link fault and needs no
    // writer. A fault recorded by an earlier probe (whose claim the
    // section 6.3 crash rule keeps for reconciliation) must refuse
    // cleanly here, before any new claim is taken — otherwise every
    // later read would leak another permanent pre-open claim while the
    // fault persists. The lease still precedes every actual writer
    // effect below (staging, linking, spawning).
    assertLoginSafe();
    const held = holdWriterLease(probeStore, "account-probe");
    if (held.state !== "held") {
      throw new Error(
        held.state === "busy"
          ? "mistral-vibe account probe store is busy; refusing to start a writer"
          : `mistral-vibe account probe store is unsafe (${held.reason}); refusing to start a writer`,
      );
    }
    lease = held.lease;
    await stageProbeVibeHome(probeHome);
    verifyLogin = options?.sourceVibeHome
      ? await linkHostLogin(probeHome, join(normalizeVibeHomePath(options.sourceVibeHome), ".env"))
      : await linkHostLogin(probeHome);
    proc = spawnAcpProbe(probeHome, {
      signal: options?.signal,
      disableMcp: true,
      disableTools: true,
      disableSessionLogging: true,
    });
    client = new AcpClient(proc, {
      onUpdate() {},
      onPermissionRequest: () => ({ outcome: "denied" as const }),
      onDiagnostic() {},
    }, { disableDump: true });
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: CLIENT_CAPABILITIES,
      clientInfo: CLIENT_INFO,
    }, { signal: options?.signal });
    result = await read(client, probeHome, options?.signal);
    try {
      if (verifyLogin) await verifyLogin();
    } catch (error) {
      loginFaulted = true;
      throw error;
    }
    afterRead?.();
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
    if (isLoginFault(error)) {
      loginFaulted = true;
      recordStatus({ lastError: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    try { client?.dispose(); } catch { /* already disposed */ }
    // An exit already observed before this teardown was not ours: unknown /
    // crash exit keeps the claim (design section 6.3 crash rule).
    const alreadyExited = proc
      ? proc.exitCode !== null || proc.signalCode !== null
      : false;
    await forceKillProcess(proc);
    if (lease) {
      if (!proc) {
        // Proven pre-open failure: no writer ever started, so always back
        // this probe's own claim out (design section 6.3), even when the
        // failure was a login fault discovered while staging. Keeping it
        // would leak one permanent claim per later read; the recorded
        // global fault itself refuses later probes before they lease.
        try { lease.release(); } catch { /* already released */ }
      } else if (!alreadyExited && !loginFaulted && verifyLogin) {
        // Final checkpoint after observed exit: the claim is released only
        // when the login link still verifies intact. The persistent probe
        // store keeps its link either way (shared store, never unlinked
        // here); a fault or uncertain checkpoint keeps the claim AND is
        // surfaced below — it must never be swallowed over a reading
        // already taken, which would be reported as current verified.
        try {
          await verifyLogin();
          try { lease.release(); } catch { /* already released */ }
        } catch (error) {
          postExitFault = error;
          loginFaulted = true;
          recordStatus({ lastError: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }
  if (postExitFault !== undefined && !hasPrimaryError) {
    throw postExitFault;
  }
  if (hasPrimaryError) throw primaryError;
  return result!;
}

/** Raw qualified tool-less private ephemeral account snapshot for allowance. */
export async function readVibeAllowanceProbe(options?: {
  signal?: AbortSignal;
  sourceVibeHome?: string;
}): Promise<VibeAccountSnapshot> {
  return withAccountProbe(options, (client, probeHome, signal) =>
    readAccountSnapshotOnAcpClient(client, {
      cwd: join(probeHome, "workspace"),
      signal,
    }),
  );
}

/**
 * Read the Vibe account and budget on a short-lived probe that links the host
 * login by reference (metadata only) and never reads credential bytes.
 * Records the legacy readout and returns it. This never reuses another
 * session's connection.
 */
export async function queryVibeAccountStatus(options?: { signal?: AbortSignal; sourceVibeHome?: string }): Promise<VibeAccountInfo> {
  const snapshot = await withAccountProbe(options, (client, probeHome, signal) =>
    readAccountSnapshotOnAcpClient(client, { cwd: join(probeHome, "workspace"), signal }),
  );
  const info = parseAccountInfo(snapshot.account, snapshot.identity);
  recordStatus({ account: info, loginLinked: true });
  return info;
}
