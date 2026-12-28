/**
 * Which models the installed build offers this login, learned from the server.
 *
 * Zero hardcoded built-in models. The catalog is rebuilt dynamically from:
 * - Pi's persisted `models-store.json` (startup seed, read-only), and
 * - Vibe 3.1.5 `vibe-app-server` `config/read` (the account catalog), queried
 *   by `queryVibeCatalog` and published through the native `createProvider`
 *   `refreshModels` hook, which Pi persists into `models-store.json`.
 * The tether keeps no private catalog cache of its own.
 */

import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createProvider, type Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { AcpClient, CLIENT_INFO } from "./acp-client.js";
import {
  modelsFromAppServerConfig,
  setVibeCatalog,
  specsFromPiModels,
  vibeModels,
  type VibeModelSpec,
} from "./catalog.js";
import { hostVibeHomePath, normalizeVibeHomePath } from "./data-dir.js";
import { recordStatus } from "./cli-status.js";
import { PROVIDER_ID } from "./event-bridge.js";
import { forceKillProcess, resolveAppServer, spawnVibeAppServer } from "./process-manager.js";
import { streamViaAcp } from "./provider.js";
import { runtimeDir } from "./runtime-dir.js";
import { retireParkedCliProcessesOutsideScope } from "./cli-process.js";

export const VIBE_SCOPE_ETAG_PREFIX = "vibe-scope:v1:";

export const DEFAULT_MISTRAL_API_BASE = "https://api.mistral.ai/v1";

export interface VibeCatalogScope {
  endpoint: string;
  accountId: string;
  workspaceId: string | null;
  organizationId: string | null;
}

export function normalizeEndpoint(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const stripped = trimmed.replace(/\/+$/, "");
  if (stripped.length === 0) return undefined;
  return stripped;
}

export function nonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed;
}

export function serializeVibeScope(scope: VibeCatalogScope): string {
  const endpoint = normalizeEndpoint(scope.endpoint);
  if (endpoint === undefined) throw new TypeError("Vibe catalog scope endpoint must be non-empty");
  return (
    VIBE_SCOPE_ETAG_PREFIX +
    JSON.stringify({
      endpoint,
      accountId: scope.accountId,
      workspaceId: scope.workspaceId ?? null,
      organizationId: scope.organizationId ?? null,
    })
  );
}

export function parseVibeScope(etag: unknown): VibeCatalogScope | undefined {
  if (typeof etag !== "string") return undefined;
  if (!etag.startsWith(VIBE_SCOPE_ETAG_PREFIX)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(etag.slice(VIBE_SCOPE_ETAG_PREFIX.length));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const endpoint = normalizeEndpoint(record.endpoint);
  if (endpoint === undefined) return undefined;
  const accountId = nonEmptyString(record.accountId);
  if (accountId === undefined) return undefined;
  let workspaceId: string | null;
  if (record.workspaceId === null) {
    workspaceId = null;
  } else {
    const value = nonEmptyString(record.workspaceId);
    if (value === undefined) return undefined;
    workspaceId = value;
  }
  let organizationId: string | null;
  if (record.organizationId === null) {
    organizationId = null;
  } else {
    const value = nonEmptyString(record.organizationId);
    if (value === undefined) return undefined;
    organizationId = value;
  }
  return { endpoint, accountId, workspaceId, organizationId };
}

let activeCatalogScope: VibeCatalogScope | undefined;

export function getActiveCatalogScope(): VibeCatalogScope | undefined {
  return activeCatalogScope ? { ...activeCatalogScope } : undefined;
}

export function setActiveCatalogScope(scope: VibeCatalogScope | undefined): void {
  activeCatalogScope = scope ? { ...scope } : undefined;
}

export function scopeFromIdentityPayload(payload: unknown, endpoint: unknown): VibeCatalogScope | undefined {
  const normalizedEndpoint = normalizeEndpoint(endpoint);
  if (!normalizedEndpoint) return undefined;
  if (payload === null || typeof payload !== "object") return undefined;
  const raw = (payload as Record<string, unknown>).identity;
  const identity = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : (payload as Record<string, unknown>);
  const accountId = nonEmptyString(identity.id);
  if (!accountId) return undefined;
  const ws = identity.workspace;
  const workspaceId = ws && typeof ws === "object" ? (nonEmptyString((ws as Record<string, unknown>).id) ?? null) : null;
  const org = identity.organization;
  const organizationId = org && typeof org === "object" ? (nonEmptyString((org as Record<string, unknown>).id) ?? null) : null;
  return { endpoint: normalizedEndpoint, accountId, workspaceId, organizationId };
}

export function scopesEqual(
  a: VibeCatalogScope | undefined,
  b: VibeCatalogScope | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return (
    a.endpoint === b.endpoint &&
    a.accountId === b.accountId &&
    a.workspaceId === b.workspaceId &&
    a.organizationId === b.organizationId
  );
}

/**
 * True when any model present in `previous` loses known effort metadata in
 * `next` (either `effortLevelsKnown` regresses from `true` to `false`, or any
 * previously offered effort level is absent in `next`).
 */
export function hasEffortMetadataShrink(
  previous: readonly VibeModelSpec[],
  next: readonly VibeModelSpec[],
): boolean {
  const nextById = new Map(next.map((spec) => [spec.id, spec]));
  for (const prev of previous) {
    const candidate = nextById.get(prev.id);
    if (!candidate) continue;
    if (prev.effortLevelsKnown && !candidate.effortLevelsKnown) return true;
    if (prev.effortLevelsKnown) {
      const offered = new Set(candidate.effortLevels);
      for (const level of prev.effortLevels) {
        if (!offered.has(level)) return true;
      }
    }
  }
  return false;
}

/**
 * Read one regular file without ever following a symlinked leaf: the open
 * uses NOFOLLOW and the descriptor must be a regular file, so a path that
 * points at a credential file through a symlink is refused instead of being
 * opened. A symlinked home directory still works, since only the leaf is
 * checked.
 */
export function readRegularFileNoFollow(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return undefined;
    return readFileSync(fd, "utf-8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** Own-provider chat models from untrusted model data (stored or persisted). */
export function ownPiModels(models: readonly unknown[], providerId: string = PROVIDER_ID): Model<any>[] {
  if (!Array.isArray(models)) return [];
  const seen = new Set<string>();
  const out: Model<any>[] = [];
  for (const entry of models) {
    const m = (entry ?? {}) as Record<string, any>;
    if (m.provider !== providerId) continue;
    if (typeof m.id !== "string" || m.id.length === 0) continue;
    if (m.type !== undefined && m.type !== "chat") continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(entry as Model<any>);
  }
  return out;
}

function readStartupSnapshot(agentDir: string): { specs: VibeModelSpec[]; scope: VibeCatalogScope | undefined } {
  try {
    const text = readRegularFileNoFollow(join(agentDir, "models-store.json"));
    if (text === undefined) return { specs: [], scope: undefined };
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
    const entry = parsed?.[PROVIDER_ID];
    const scope = parseVibeScope(entry?.etag);
    if (scope === undefined) return { specs: [], scope: undefined };
    const models = entry?.models;
    return {
      specs: specsFromPiModels(ownPiModels(Array.isArray(models) ? (models as unknown[]) : [])),
      scope,
    };
  } catch {
    return { specs: [], scope: undefined };
  }
}

/**
 * Startup seed: Pi's persisted model store, read-only, restored to specs.
 * Never throws, never writes, and never follows a symlinked leaf (a
 * symlinked `models-store.json` reads as empty rather than dereferencing
 * it). A stored list is restored only when its entry carries a valid
 * scope etag; unscoped or invalid entries fail closed.
 */
export function readStartupModels(agentDir: string = getAgentDir()): VibeModelSpec[] {
  return readStartupSnapshot(agentDir).specs;
}

export type VibeCatalogQueryResult =
  | { status: "unavailable"; reason: string }
  | { status: "error"; reason: string }
  | { status: "signed_out"; serverVersion?: string }
  | { status: "unverified_scope"; reason: string; serverVersion?: string }
  | { status: "catalog_failed"; scope: VibeCatalogScope; models: VibeModelSpec[]; reason: string; serverVersion?: string }
  | { status: "ok"; models: VibeModelSpec[]; complete: true; scope: VibeCatalogScope; serverVersion?: string };

/**
 * Query the Vibe account model catalog through `vibe-app-server`
 * (`initialize` -> `initialized` -> `setup/status` -> `config/read`,
 * plus `session/start` -> `identity/read` on the same child to attest
 * account, workspace and endpoint scope).
 * Never throws for expected probe failures: `unavailable`, `signed_out`,
 * `unverified_scope`, `catalog_failed` and `error` results carry the
 * honest reason instead.
 */
export async function queryVibeCatalog(options?: {
  sourceVibeHome?: string;
  refresh?: boolean;
  signal?: AbortSignal;
}): Promise<VibeCatalogQueryResult> {
  const signal = options?.signal;
  let appServer: string | undefined;
  try {
    appServer = resolveAppServer();
  } catch (error) {
    return { status: "error", reason: error instanceof Error ? error.message : String(error) };
  }
  if (!appServer) return { status: "unavailable", reason: "vibe-app-server not found" };
  let sourceVibeHome: string;
  try {
    sourceVibeHome = options?.sourceVibeHome ? normalizeVibeHomePath(options.sourceVibeHome) : hostVibeHomePath();
  } catch (error) {
    return { status: "error", reason: error instanceof Error ? error.message : String(error) };
  }
  const probeCwd = join(runtimeDir(), `catalog-probe-${randomUUID().slice(0, 8)}`);
  let proc: ReturnType<typeof spawnVibeAppServer> | undefined;
  let client: AcpClient | undefined;
  try {
    mkdirSync(probeCwd, { recursive: true, mode: 0o700 });
    proc = spawnVibeAppServer({ cwd: probeCwd, vibeHome: sourceVibeHome, signal });
    client = new AcpClient(proc, {
      onUpdate() {},
      onPermissionRequest: () => ({ outcome: "denied" as const }),
      onDiagnostic() {},
    }, { disableDump: true });
    const initialized = await client.request(
      "initialize",
      {
        clientInfo: { name: CLIENT_INFO.name, version: CLIENT_INFO.version, entrypoint: "cli" },
        capabilities: {},
      },
      { signal },
    );
    const serverVersion = typeof initialized?.serverInfo?.version === "string" ? initialized.serverInfo.version : undefined;
    client.notify("initialized", {});
    const setup = await client.request("setup/status", { provider: "mistral" }, { signal });
    const signedIn =
      setup?.hasApiKey === true ||
      nonEmptyString(setup?.activeCredentialSource) !== undefined ||
      nonEmptyString(setup?.mistralActiveCredentialSource) !== undefined;
    if (!signedIn) return { status: "signed_out", serverVersion };
    const endpoint = normalizeEndpoint(setup?.mistralProvider?.apiBase ?? setup?.provider?.apiBase);
    let models: VibeModelSpec[] = [];
    let complete = false;
    let configReadError: string | undefined;
    try {
      const read = await client.request(
        "config/read",
        { cwd: probeCwd, refreshModelCatalog: options?.refresh === true },
        { signal },
      );
      const parsed = modelsFromAppServerConfig(read?.config);
      models = parsed.models;
      complete = parsed.complete;
    } catch (error) {
      if (signal?.aborted) throw error;
      configReadError = error instanceof Error ? error.message : String(error);
      models = [];
      complete = false;
    }
    let scope: VibeCatalogScope | undefined;
    try {
      const started = await client.request(
        "session/start",
        { kind: "ephemeral", agentConfig: { cwd: probeCwd, enabledTools: [] } },
        { signal },
      );
      const sessionId = nonEmptyString(started?.state?.session?.id) ?? nonEmptyString(started?.session?.id);
      if (sessionId) {
        const identResp = await client.request("identity/read", { sessionId }, { signal });
        scope = scopeFromIdentityPayload(identResp, endpoint);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      scope = undefined;
    }
    if (!scope) {
      return {
        status: "unverified_scope",
        reason: "Mistral Vibe could not verify the signed-in account, workspace, and endpoint scope. Run /vibe-login to sign in.",
        serverVersion,
      };
    }
    if (configReadError || !complete || models.length === 0) {
      return {
        status: "catalog_failed",
        scope,
        models,
        reason: configReadError ?? "Mistral Vibe returned only local fallback models (account catalog not fetched).",
        serverVersion,
      };
    }
    return { status: "ok", models, complete: true, scope, serverVersion };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { status: "error", reason: error instanceof Error ? error.message : String(error) };
  } finally {
    try { client?.dispose(); } catch { /* already disposed */ }
    await forceKillProcess(proc);
    await rm(probeCwd, { recursive: true, force: true }).catch(() => {});
  }
}

export type VibeScopeAttestationResult =
  | { status: "ok"; scope: VibeCatalogScope; serverVersion?: string }
  | { status: "signed_out"; serverVersion?: string }
  | { status: "unverified"; reason: string; serverVersion?: string }
  | { status: "unavailable"; reason: string }
  | { status: "error"; reason: string };

/**
 * Attest the signed-in account scope through `vibe-app-server`
 * (`initialize` -> `initialized` -> `setup/status`, plus
 * `session/start` -> `identity/read` on the same child).
 * Never throws for expected probe failures except on abort.
 */
export async function attestVibeScope(options?: {
  sourceVibeHome?: string;
  signal?: AbortSignal;
}): Promise<VibeScopeAttestationResult> {
  const signal = options?.signal;
  let appServer: string | undefined;
  try {
    appServer = resolveAppServer();
  } catch (error) {
    return { status: "error", reason: error instanceof Error ? error.message : String(error) };
  }
  if (!appServer) return { status: "unavailable", reason: "vibe-app-server not found" };
  let sourceVibeHome: string;
  try {
    sourceVibeHome = options?.sourceVibeHome ? normalizeVibeHomePath(options.sourceVibeHome) : hostVibeHomePath();
  } catch (error) {
    return { status: "error", reason: error instanceof Error ? error.message : String(error) };
  }
  const probeCwd = join(runtimeDir(), `scope-probe-${randomUUID().slice(0, 8)}`);
  let proc: ReturnType<typeof spawnVibeAppServer> | undefined;
  let client: AcpClient | undefined;
  try {
    mkdirSync(probeCwd, { recursive: true, mode: 0o700 });
    proc = spawnVibeAppServer({ cwd: probeCwd, vibeHome: sourceVibeHome, signal });
    client = new AcpClient(proc, {
      onUpdate() {},
      onPermissionRequest: () => ({ outcome: "denied" as const }),
      onDiagnostic() {},
    }, { disableDump: true });
    const initialized = await client.request(
      "initialize",
      {
        clientInfo: { name: CLIENT_INFO.name, version: CLIENT_INFO.version, entrypoint: "cli" },
        capabilities: {},
      },
      { signal },
    );
    const serverVersion = typeof initialized?.serverInfo?.version === "string" ? initialized.serverInfo.version : undefined;
    client.notify("initialized", {});
    const setup = await client.request("setup/status", { provider: "mistral" }, { signal });
    const signedIn =
      setup?.hasApiKey === true ||
      nonEmptyString(setup?.activeCredentialSource) !== undefined ||
      nonEmptyString(setup?.mistralActiveCredentialSource) !== undefined;
    if (!signedIn) return { status: "signed_out", serverVersion };
    const endpoint = normalizeEndpoint(setup?.mistralProvider?.apiBase ?? setup?.provider?.apiBase);
    let scope: VibeCatalogScope | undefined;
    try {
      const started = await client.request(
        "session/start",
        { kind: "ephemeral", agentConfig: { cwd: probeCwd, enabledTools: [] } },
        { signal },
      );
      const sessionId = nonEmptyString(started?.state?.session?.id) ?? nonEmptyString(started?.session?.id);
      if (sessionId) {
        const identResp = await client.request("identity/read", { sessionId }, { signal });
        scope = scopeFromIdentityPayload(identResp, endpoint);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      scope = undefined;
    }
    if (!scope) {
      return {
        status: "unverified",
        reason: "Mistral Vibe could not verify the signed-in account, workspace, and endpoint scope.",
        serverVersion,
      };
    }
    return { status: "ok", scope, serverVersion };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { status: "error", reason: error instanceof Error ? error.message : String(error) };
  } finally {
    try { client?.dispose(); } catch { /* already disposed */ }
    await forceKillProcess(proc);
    await rm(probeCwd, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * The native Pi provider for Mistral Vibe. Pi owns persistence: this
 * provider seeds from `models-store.json`, never shrinks on a background
 * refresh within the same scope, and only an explicit forced refresh may
 * replace the catalog with a complete list (or fail loudly when none is
 * available). Stored lists are bound to the account and endpoint scope
 * that produced them.
 */
export function createVibeProvider(options?: {
  stream?: any;
  agentDir?: string;
  queryCatalog?: typeof queryVibeCatalog;
  onNotice?: (message: string) => void;
}): any {
  const stream = options?.stream ?? streamViaAcp;
  const agentDir = options?.agentDir ?? getAgentDir();
  const queryCatalog = options?.queryCatalog ?? queryVibeCatalog;
  const provider: any = createProvider({
    id: PROVIDER_ID,
    name: "Mistral Vibe",
    baseUrl: "pi-mistral-vibe-tether",
    auth: {
      apiKey: {
        name: "Mistral Vibe CLI",
        login: async () => {
          throw new Error("Use /vibe-login to sign in to Mistral Vibe.");
        },
        check: async () => ({ type: "api_key" as const, source: "Mistral Vibe CLI" }),
        resolve: async () => ({ auth: { apiKey: "unused" }, source: "Mistral Vibe CLI" }),
      },
    },
    models: [],
    api: { stream, streamSimple: stream },
  } as any);
  provider.refreshModelsAuth = "configured";

  const snapshot = readStartupSnapshot(agentDir);
  setActiveCatalogScope(snapshot.scope);
  let selected: Model<any>[] = vibeModels({ images: true }, snapshot.specs);
  let currentScope: VibeCatalogScope | undefined = snapshot.scope;
  setVibeCatalog(snapshot.specs);
  provider.getModels = provider.getAllModels = () => selected;

  function emitNotice(message: string): void {
    if (options?.onNotice) options.onNotice(message);
    else console.warn(`[pi-mistral-vibe-tether] ${message}`);
  }

  async function clearCatalog(context: any, forced: boolean, nextScope?: VibeCatalogScope): Promise<void> {
    await retireParkedCliProcessesOutsideScope(nextScope, nextScope ? "scope_changed" : "scope_cleared");
    setActiveCatalogScope(nextScope);
    const update = () => {
      selected = [];
      currentScope = nextScope;
      setActiveCatalogScope(nextScope);
      setVibeCatalog([]);
    };
    try {
      await context.publish({ persist: null, update });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (forced || (code !== "EACCES" && code !== "EPERM" && code !== "EROFS")) throw error;
      await context.publish({ update });
    }
  }

  provider.refreshModels = async (context: any) => {
    if (context.signal.aborted) return;
    const storedScope = parseVibeScope(context.stored?.etag);
    const storedModels = storedScope ? ownPiModels(context.stored?.models ?? []) : [];
    if (!context.allowNetwork) {
      if (!storedScope) {
        await retireParkedCliProcessesOutsideScope(undefined, "scope_cleared");
        setActiveCatalogScope(undefined);
        await context.publish({
          update: () => {
            selected = [];
            currentScope = undefined;
            setActiveCatalogScope(undefined);
            setVibeCatalog([]);
          },
        });
        return;
      }
      if (currentScope && !scopesEqual(currentScope, storedScope)) {
        return;
      }
      const known = new Map(selected.map((model: any) => [model.id, model]));
      for (const model of storedModels) known.set(model.id, model);
      const merged = [...known.values()];
      setActiveCatalogScope(storedScope);
      await context.publish({
        update: () => {
          selected = merged;
          currentScope = storedScope;
          setActiveCatalogScope(storedScope);
          setVibeCatalog(specsFromPiModels(merged));
        },
      });
      return;
    }
    if (context.signal.aborted) return;
    const forced = context.force === true;
    const previousModels = selected.length > 0 ? selected : storedModels;
    const previousScope = currentScope ?? storedScope;
    const answer = await queryCatalog({ refresh: true, signal: context.signal });
    if (context.signal.aborted) return;
    if (answer.status === "signed_out") {
      await clearCatalog(context, forced, undefined);
      recordStatus({ loginLinked: false, offeredModels: undefined });
      const message = "Mistral Vibe is not signed in. Run /vibe-login to sign in.";
      if (previousModels.length > 0 && !forced) {
        emitNotice("Mistral Vibe is signed out; previously stored models were cleared. Run /vibe-login to sign in.");
      }
      if (forced || previousModels.length > 0) throw new Error(message);
      return;
    }
    if (answer.status === "unverified_scope" || answer.status === "unavailable" || answer.status === "error") {
      await retireParkedCliProcessesOutsideScope(undefined, "scope_unverified");
      const raw = answer.reason || "Mistral Vibe could not verify the signed-in account scope.";
      if (previousScope !== undefined && previousModels.length > 0) {
        const preservedSpecs = specsFromPiModels(previousModels);
        setActiveCatalogScope(previousScope);
        await context.publish({
          update: () => {
            selected = previousModels;
            currentScope = previousScope;
            setActiveCatalogScope(previousScope);
            setVibeCatalog(preservedSpecs);
          },
        });
        recordStatus({ offeredModels: preservedSpecs.map((s) => s.id) });
        if (forced) throw new Error(raw);
        return;
      }
      recordStatus({ offeredModels: undefined });
      if (forced) throw new Error(raw);
      return;
    }
    if (answer.status === "catalog_failed") {
      const sameScope = scopesEqual(previousScope, answer.scope);
      if (sameScope && previousModels.length > 0) {
        const preservedSpecs = specsFromPiModels(previousModels);
        setActiveCatalogScope(previousScope);
        await context.publish({
          update: () => {
            selected = previousModels;
            currentScope = previousScope;
            setActiveCatalogScope(previousScope);
            setVibeCatalog(preservedSpecs);
          },
        });
        if (forced) throw new Error(answer.reason);
        return;
      }
      await clearCatalog(context, forced, answer.scope);
      recordStatus({ offeredModels: undefined });
      const switched = previousScope !== undefined && previousModels.length > 0;
      const message = switched
        ? `Mistral Vibe switched account or endpoint scope, and the new account's model catalog could not be loaded (${answer.reason}). Previous account models were hidden.`
        : answer.reason;
      if (switched) emitNotice(message);
      if (forced || switched) throw new Error(message);
      return;
    }
    const nextModels = vibeModels({ images: true }, answer.models);
    const nextEtag = serializeVibeScope(answer.scope);
    const sameScope = scopesEqual(previousScope, answer.scope);
    const previousSpecs = specsFromPiModels(previousModels);
    const candidateIds = new Set(nextModels.map((m: any) => m.id));
    const removedIds = previousModels.map((m: any) => m.id).filter((id: string) => !candidateIds.has(id));
    const effortShrank = hasEffortMetadataShrink(previousSpecs, answer.models);
    await retireParkedCliProcessesOutsideScope(answer.scope, "scope_changed");
    if (!forced && sameScope && (removedIds.length > 0 || effortShrank)) {
      if (selected.length === 0 && previousModels.length > 0) {
        setActiveCatalogScope(previousScope);
        await context.publish({
          update: () => {
            selected = previousModels;
            currentScope = previousScope;
            setActiveCatalogScope(previousScope);
            setVibeCatalog(previousSpecs);
          },
        });
      }
      return;
    }
    recordStatus({ loginLinked: true, offeredModels: answer.models.map((s) => s.id) });
    const applyNext = () => {
      selected = nextModels;
      currentScope = answer.scope;
      setActiveCatalogScope(answer.scope);
      setVibeCatalog(answer.models);
    };
    setActiveCatalogScope(answer.scope);
    if (
      !forced &&
      sameScope &&
      context.stored?.etag === nextEtag &&
      isDeepStrictEqual(storedModels, nextModels)
    ) {
      await context.publish({ update: applyNext });
    } else {
      try {
        await context.publish({
          persist: { models: nextModels, checkedAt: Date.now(), etag: nextEtag },
          update: applyNext,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (forced || (code !== "EACCES" && code !== "EPERM" && code !== "EROFS")) throw error;
        await context.publish({ update: applyNext });
      }
    }
    if (forced && removedIds.length > 0) {
      const label = removedIds.length === 1 ? "model" : "models";
      emitNotice(
        sameScope
          ? `Mistral Vibe catalog refresh removed ${label}: ${removedIds.join(", ")}.`
          : `Mistral Vibe switched account scope; removed prior ${label}: ${removedIds.join(", ")}.`,
      );
    }
  };

  return provider;
}
