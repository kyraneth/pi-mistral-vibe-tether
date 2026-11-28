/**
 * Delegated browser sign-in for the official `vibe-acp` server.
 *
 * The login child runs with the source `VIBE_HOME` in a fresh empty private
 * working directory, through the official server's delegated browser
 * authentication, with tools and session logging disabled. The tether never
 * reads, copies, or prints credential bytes; after the sign-in completes it
 * reads the account and identity metadata in that same child so the probe
 * keeps the tenant that just authenticated.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, CLIENT_CAPABILITIES, CLIENT_INFO } from "./acp-client.js";
import { hostVibeHomePath, normalizeVibeHomePath } from "./data-dir.js";
import { recordStatus, vibeBudgetWarning, type VibeAccountInfo } from "./cli-status.js";
import { readAccountOnAcpClient, retireAllCliProcesses } from "./cli-process.js";
import { sanitizeUntrustedDiagnostic } from "./errors.js";
import { forceKillProcess, spawnVibeAcp } from "./process-manager.js";
import { removeTreeSync, runtimeDir } from "./runtime-dir.js";

export const LOGIN_WIDGET_KEY = "pi-mistral-vibe-login";

export interface VibeLoginOptions {
  signal?: AbortSignal;
  sourceVibeHome?: string;
  onSignInUrl?: (input: { signInUrl: string; expiresAt?: string }) => void;
}

export type VibeLoginResult =
  | {
      status: "completed";
      account?: VibeAccountInfo;
      budgetWarning?: string;
      agentVersion?: string;
      accountError?: string;
    }
  | { status: "fallback"; reason: string; command: "vibe --setup" }
  | { status: "cancelled"; persisted?: boolean };

function isAbortError(error: unknown): boolean {
  return error instanceof Error && /abort/i.test(error.message);
}

function isSafeUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0) return false;
  if (/[\s\x00-\x1f\x7f]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export async function runVibeLogin(options?: VibeLoginOptions): Promise<VibeLoginResult> {
  const sourceVibeHome = options?.sourceVibeHome ? normalizeVibeHomePath(options.sourceVibeHome) : hostVibeHomePath();
  const runAbort = new AbortController();
  const forwardAbort = () => runAbort.abort();
  if (options?.signal) {
    if (options.signal.aborted) runAbort.abort();
    else options.signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const loginCwd = join(runtimeDir(), `login-cwd-${randomUUID().slice(0, 8)}`);
  mkdirSync(loginCwd, { recursive: true, mode: 0o700 });
  let proc: ReturnType<typeof spawnVibeAcp> | undefined;
  let client: AcpClient | undefined;
  let agentVersion: string | undefined;
  let fallbackResult: VibeLoginResult | undefined;
  let didComplete = false;
  let retired = false;
  let account: VibeAccountInfo | undefined;
  let accountError: string | undefined;
  try {
    proc = spawnVibeAcp({ cwd: loginCwd, vibeHome: sourceVibeHome, disableMcp: true, disableTools: true, disableSessionLogging: true });
    client = new AcpClient(proc, {
      onUpdate() {},
      onPermissionRequest: () => ({ outcome: "denied" as const }),
      onDiagnostic() {},
    }, { disableDump: true });
    const initialized = await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { ...CLIENT_CAPABILITIES, _meta: { "browser-auth-delegated": true } },
        clientInfo: CLIENT_INFO,
      },
      { signal: runAbort.signal, cancelOnAbort: true },
    );
    const version = typeof initialized?.agentInfo?.version === "string" ? initialized.agentInfo.version : undefined;
    const name = typeof initialized?.agentInfo?.name === "string" ? initialized.agentInfo.name : undefined;
    if (version !== undefined || name !== undefined) {
      recordStatus({
        ...(version !== undefined ? { agentVersion: version } : {}),
        ...(name !== undefined ? { agentName: name } : {}),
      });
    }
    if (version !== undefined) agentVersion = version;
    const methods = Array.isArray(initialized?.authMethods) ? initialized.authMethods : [];
    const offered = methods.some((method: any) => method?.id === "browser-auth-delegated");
    if (!offered) {
      fallbackResult = {
        status: "fallback",
        reason: "The official vibe-acp does not advertise the delegated browser sign-in method.",
        command: "vibe --setup",
      };
    } else {
      const started = await client.request(
        "authenticate",
        { methodId: "browser-auth-delegated", _meta: { action: "start" } },
        { signal: runAbort.signal, cancelOnAbort: true },
      );
      const delegatedStart = started?.["_meta"]?.["browser-auth-delegated"] ?? started?._meta?.["browser-auth-delegated"];
      const attemptId = delegatedStart?.attemptId;
      const signInUrl = delegatedStart?.signInUrl;
      const expiresAt = typeof delegatedStart?.expiresAt === "string" ? delegatedStart.expiresAt : undefined;
      if (typeof attemptId !== "string" || attemptId.length === 0) {
        throw new Error("Delegated browser sign-in did not return an attempt id.");
      }
      if (!isSafeUrl(signInUrl)) {
        throw new Error("Delegated browser sign-in returned an invalid sign-in URL.");
      }
      options?.onSignInUrl?.({ signInUrl, ...(expiresAt !== undefined ? { expiresAt } : {}) });
      const completed = await client.request(
        "authenticate",
        { methodId: "browser-auth-delegated", _meta: { action: "complete", attemptId } },
        { signal: runAbort.signal, cancelOnAbort: true },
      );
      const delegatedDone = completed?.["_meta"]?.["browser-auth-delegated"] ?? completed?._meta?.["browser-auth-delegated"];
      const persistResult = delegatedDone?.persistResult;
      if (typeof persistResult === "string" && persistResult !== "completed" && persistResult !== "saved") {
        throw new Error("Delegated browser sign-in could not persist the credential.");
      }
      didComplete = true;
      recordStatus({ account: undefined, loginLinked: true });
      await retireAllCliProcesses("vibe-login");
      retired = true;
      const routeFields: Array<[string, unknown]> = [
        ["persistProviderResult", delegatedDone?.persistProviderResult],
        ["persistConsoleBaseUrlResult", delegatedDone?.persistConsoleBaseUrlResult],
        ["persistVibeBaseUrlResult", delegatedDone?.persistVibeBaseUrlResult],
      ];
      const failedRouteFields: string[] = [];
      for (const [fieldName, fieldValue] of routeFields) {
        if (fieldValue !== undefined && fieldValue !== "completed") {
          failedRouteFields.push(`${fieldName}=${sanitizeUntrustedDiagnostic(String(fieldValue)) || "failed"}`);
        }
      }
      if (failedRouteFields.length > 0) {
        accountError = `Credential was saved, but Vibe could not persist the tenant/account route (${failedRouteFields.join(", ")}); skipped account readout because the account route could not be confirmed.`;
      } else if (!runAbort.signal.aborted) {
        try {
          const probed = await readAccountOnAcpClient(client, { cwd: loginCwd, signal: runAbort.signal });
          account = probed;
          recordStatus({ account, loginLinked: true });
        } catch (probeError) {
          if (runAbort.signal.aborted || options?.signal?.aborted || isAbortError(probeError)) {
            throw probeError;
          }
          accountError = sanitizeUntrustedDiagnostic(probeError instanceof Error ? probeError.message : String(probeError)) || "Account details could not be read.";
        }
      }
    }
  } catch (error) {
    if (runAbort.signal.aborted || isAbortError(error)) {
      return didComplete ? { status: "cancelled", persisted: true } : { status: "cancelled" };
    }
    const message = sanitizeUntrustedDiagnostic(error instanceof Error ? error.message : String(error));
    throw new Error(message || "Delegated browser sign-in failed.");
  } finally {
    try {
      client?.dispose();
    } catch {
      /* already disposed */
    }
    await forceKillProcess(proc);
    try {
      removeTreeSync(loginCwd);
    } catch {
      /* already gone */
    }
    if (options?.signal) options.signal.removeEventListener("abort", forwardAbort);
    if (didComplete && !retired) {
      await retireAllCliProcesses("vibe-login");
      retired = true;
    }
  }
  if (fallbackResult) return fallbackResult;
  if (!didComplete) {
    if (runAbort.signal.aborted) return { status: "cancelled" };
    throw new Error("Delegated browser sign-in failed.");
  }
  if (runAbort.signal.aborted) return { status: "cancelled", persisted: true };
  if (!retired) {
    await retireAllCliProcesses("vibe-login");
    retired = true;
  }
  return {
    status: "completed",
    ...(account !== undefined ? { account } : {}),
    budgetWarning: vibeBudgetWarning(account),
    ...(agentVersion !== undefined ? { agentVersion } : {}),
    ...(accountError !== undefined ? { accountError } : {}),
  };
}
