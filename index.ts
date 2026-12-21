/**
 * Pi extension entry point for pi-mistral-vibe-tether.
 *
 * Registers a custom provider that routes LLM calls through Mistral's
 * official `vibe-acp` server (ACP / JSON-RPC over stdio), and gives vibe
 * Pi's tools through the handoff broker so Pi remains the only tool
 * executor and history owner.
 */

import { registerApiDispatch } from "pi-tether-core/register";
import { registerTetherUsage } from "pi-tether-core/usage";
import { registerAllowanceSurfaces, renderAllowance } from "pi-tether-core/allowance";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { streamViaAcp } from "./src/provider.js";
import { modelSpecFor, parseCliRequestedThinking, vibeCatalog } from "./src/catalog.js";
import { DEFAULT_MISTRAL_API_BASE, createVibeProvider, getActiveCatalogScope, queryVibeCatalog } from "./src/model-discovery.js";
import { cliStatusLine, formatLoginAccountSummary, recordStatus, cliStatus } from "./src/cli-status.js";
import { LOGIN_WIDGET_KEY, runVibeLogin } from "./src/vibe-login.js";
import { addStartupNotice, takeStartupNotices } from "./src/startup-notices.js";
import { killAllProcesses, validateCliPresence } from "./src/process-manager.js";
import { stopHandoffBroker } from "./src/handoff-broker.js";
import { cleanupRuntimeDir } from "./src/runtime-dir.js";
import { getActiveRetentionPi, queryVibeAccountStatus, retireAllCliProcesses, setActiveRetentionPi } from "./src/cli-process.js";
import { rewriteOverflowMessage } from "./src/overflow.js";
import { createVibeAllowance } from "./src/allowance.js";

import { PROVIDER_ID } from "./src/event-bridge.js";
import { DISCLOSURE_ENTRY_TYPE, rememberDisclosure, strictTransport } from "./src/degradations.js";
import { Text } from "@earendil-works/pi-tui";
import {
  NATIVE_SEARCH_ENTRY,
  NATIVE_SEARCH_NOTICE,
  NATIVE_SEARCH_NOTICE_ENTRY,
  nativeSearchEnabled,
  nativeSearchLabel,
  type NativeSearchEntry,
  type NativeSearchSurface,
} from "./src/native-search.js";

// Graceful observed-exit shutdown happens in session_shutdown / beforeExit;
// abrupt process-exit cleanup here is best-effort only (the process may not
// observe children or complete async removal after exit).
process.on("exit", () => {
  void killAllProcesses();
});
process.on("exit", () => {
  void stopHandoffBroker();
});
process.on("exit", cleanupRuntimeDir);
process.on("beforeExit", () => {
  void retireAllCliProcesses("beforeExit");
});

/** Deliver load-time configuration notices where the user can see them. */
function notifyPi(
  ctx: { hasUI: boolean; ui: { notify: (message: string, type: "warning") => void } } | undefined,
  message: string,
): void {
  if (ctx?.hasUI) ctx.ui.notify(`pi-mistral-vibe-tether: ${message}`, "warning");
  else console.warn(`[pi-mistral-vibe-tether] ${message}`);
}

export default function (pi: ExtensionAPI) {
  // Journal/flattrace turn emission belongs to the shared core; the tether's
  // provider bridge supplies the normalized evidence at the output boundary.
  const tetherUsage = registerTetherUsage(pi, PROVIDER_ID);
  let notify: (message: string) => void = (message) => notifyPi(undefined, message);
  let recordDisclosure: ((entry: any) => void) | undefined;
  let activePiSessionId: string | undefined;
  let activeStatusAbort: AbortController | undefined;
  let activeLoginAbort: AbortController | undefined;
  let activeNativeSurface: NativeSearchSurface | undefined;
  let activeModelRegistry: { refresh?: (opts: any) => Promise<any> } | undefined;
  const allowance =
    (pi as any)?.events && typeof (pi as any).events.on === "function"
      ? createVibeAllowance(pi as any, {
          sessionId: () => activePiSessionId,
          endpoint: () => getActiveCatalogScope()?.endpoint ?? DEFAULT_MISTRAL_API_BASE,
        })
      : undefined;
  const triggerScopeRefresh = async (signal?: AbortSignal) => {
    const refresh = activeModelRegistry?.refresh;
    if (typeof refresh === "function") {
      try {
        await refresh.call(activeModelRegistry, { providers: [PROVIDER_ID], allowNetwork: true, ...(signal ? { signal } : {}) });
      } catch {}
    }
  };
  // The thinking level Pi was started with; a fresh selection in Pi replaces it.
  let cliRequestedThinking: string | undefined = parseCliRequestedThinking(process.argv.slice(2));
  const nativeAnnouncedSessions = new Set<string>();

  if (nativeSearchEnabled() && !strictTransport()) {
    pi.registerEntryRenderer(NATIVE_SEARCH_NOTICE_ENTRY, (entry: any) => {
      const notice =
        entry?.data && typeof entry.data.notice === "string"
          ? entry.data.notice
          : NATIVE_SEARCH_NOTICE;
      return new Text(notice, 1, 0);
    });
    pi.registerEntryRenderer(NATIVE_SEARCH_ENTRY, (entry: any) => {
      const data = (entry?.data ?? entry) as NativeSearchEntry | undefined;
      return new Text(data ? nativeSearchLabel(data) : "", 1, 0);
    });
  }

  pi.on("session_start", (_event, ctx) => {
    // Vendor sessions opened from now on are joined in this Pi session's
    // journal; core refuses the append if the owner has moved on.
    setActiveRetentionPi({
      appendEntry: (type: string, data: unknown) => pi.appendEntry(type, data),
      sessionManager: ctx.sessionManager as any,
    });
    allowance?.invalidate();
    // The legacy account readout belongs to the previous Pi session's lane;
    // never carry it into the new session's status.
    recordStatus({ account: undefined });
    activeModelRegistry = (ctx as any)?.modelRegistry;
    activeStatusAbort?.abort();
    activeLoginAbort?.abort();
    notify = (message) => notifyPi(ctx, message);
    const sessionId = ctx.sessionManager.getSessionId();
    activePiSessionId = sessionId;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== DISCLOSURE_ENTRY_TYPE) continue;
      const data = entry.data as ({ sessionId?: string; key?: string; surface?: string } | undefined);
      if (data?.surface === "log" && !data?.key?.startsWith("vibe-unqualified-usage-version:")) continue;
      if (data?.sessionId === sessionId && typeof data.key === "string") {
        rememberDisclosure(sessionId, data.key);
      }
    }
    recordDisclosure = (entry) => pi.appendEntry(DISCLOSURE_ENTRY_TYPE, { ...entry, sessionId });
    if (nativeSearchEnabled() && !strictTransport()) {
      const alreadyNoticed = ctx.sessionManager
        .getEntries()
        .some(
          (entry: any) =>
            entry.type === "custom" &&
            entry.customType === NATIVE_SEARCH_NOTICE_ENTRY &&
            (entry.data as { sessionId?: string } | undefined)?.sessionId === sessionId,
        );
      if (alreadyNoticed) nativeAnnouncedSessions.add(sessionId);
      const hasUI = (ctx as any)?.hasUI === true;
      const surface: NativeSearchSurface = {
        announce: () => {
          if (activeNativeSurface !== surface) return;
          if (nativeAnnouncedSessions.has(sessionId)) return;
          nativeAnnouncedSessions.add(sessionId);
          pi.appendEntry(NATIVE_SEARCH_NOTICE_ENTRY, {
            sessionId,
            notice: NATIVE_SEARCH_NOTICE,
          });
          if (!hasUI) {
            console.warn(`[pi-mistral-vibe-tether] ${NATIVE_SEARCH_NOTICE}`);
          }
        },
        record: (entry) => {
          if (activeNativeSurface !== surface) return;
          pi.appendEntry(NATIVE_SEARCH_ENTRY, entry);
          if (!hasUI) {
            console.warn(`[pi-mistral-vibe-tether] ${nativeSearchLabel(entry)}`);
          }
        },
      };
      activeNativeSurface = surface;
    } else {
      activeNativeSurface = undefined;
    }
    const modelProvider =
      (ctx as any)?.model?.provider ?? (_event as any)?.model?.provider ?? (ctx as any)?.selectedModel?.provider;
    if (modelProvider === PROVIDER_ID) {
      for (const message of takeStartupNotices()) notify(message);
    }
  });

  // Non-Mistral Pi startup must never wait on Vibe: seed the provider
  // synchronously from Pi's persisted model store and register it
  // immediately without spawning anything.
  try {
    const binary = validateCliPresence();
    recordStatus({ binary });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordStatus({ lastError: message });
    addStartupNotice(message);
  }

  const streamFn = (
    model: Parameters<typeof streamViaAcp>[0],
    context: Parameters<typeof streamViaAcp>[1],
    options?: Parameters<typeof streamViaAcp>[2],
  ) => {
    for (const message of takeStartupNotices()) notify(message);
    // Pin provider-fact recording to this stream's initiation: the core
    // request captures the initiating session manager, leaf and revision
    // now, so a branch move during the prompt or a session replacement
    // during setup makes its record() refuse instead of appending the
    // retry fact to the new branch or the replaced session. The request
    // is finished exactly once when the stream settles, so no begun
    // request is left open in the journal or the trace. A stream Pi
    // initiated for a session other than the active one is refused at
    // initiation: the recorder's pin can only name the active session,
    // so its facts could never belong to the initiating one.
    const mismatchedInitiator =
      options?.sessionId !== undefined &&
      activePiSessionId !== undefined &&
      options.sessionId !== activePiSessionId;
    const request = mismatchedInitiator
      ? undefined
      : tetherUsage.beginRequest({ model: model.id });
    // The vendor-session join belongs to the session active when this stream
    // started; CliProcess refuses it if that surface is no longer active.
    const retentionPi = mismatchedInitiator ? undefined : getActiveRetentionPi();
    const recordFact = (event: string, data: unknown): unknown =>
      request ? request.record(event, data) : { journal: "failed", trace: "failed" };
    const finishRequest = (outcome: "success" | "error" | "aborted" | "unknown"): void => {
      if (!request) return;
      try {
        request.finish({ outcome });
      } catch {
        /* a finish fault must not break the stream's own completion */
      }
    };
    const isActiveSession =
      options?.sessionId !== undefined &&
      (activePiSessionId === undefined || options.sessionId === activePiSessionId);
    const spec = modelSpecFor(model.id);
    const passOff =
      isActiveSession &&
      options?.reasoning === undefined &&
      (pi as any).getThinkingLevel?.() === "off" &&
      spec !== undefined &&
      spec.effortLevelsKnown !== false &&
      (spec.effortLevels as readonly string[]).includes("off");
    let stream: ReturnType<typeof streamViaAcp>;
    try {
      const createStream = () =>
        streamViaAcp(model, context, {
          ...options,
          ...(passOff ? { reasoning: "off" as any } : {}),
          requestedThinkingLevel: isActiveSession ? cliRequestedThinking : undefined,
          notify,
          recordDisclosure,
          reportingSessionId: options?.sessionId ?? activePiSessionId,
          nativeSearch: activeNativeSurface,
          verifyScope: true,
          expectedScope: getActiveCatalogScope(),
          onScopeMismatch: triggerScopeRefresh,
          recordFact,
          ...(retentionPi ? { retentionPi } : {}),
        });
      stream = request ? request.run(createStream) : createStream();
    } catch (error) {
      finishRequest("error");
      throw error;
    }
    if (stream && typeof stream.result === "function") {
      stream.result().then(
        (message) => {
          const reason = (message as any)?.stopReason;
          finishRequest(reason === "error" ? "error" : reason === "aborted" ? "aborted" : "success");
        },
        () => finishRequest("error"),
      );
    } else {
      finishRequest("unknown");
    }
    return stream;
  };

  // Pi's provider catalog and its legacy api dispatch are separate
  // registries; print mode and nested agent loops take the second one.
  registerApiDispatch(PROVIDER_ID, streamFn);

  // The native provider owns the dynamic catalog: it seeds from Pi's
  // persisted model store and refreshes through vibe-app-server.
  pi.registerProvider(createVibeProvider({ stream: streamFn, onNotice: (message) => notify(message) }) as any);

  // Pi's own overflow recovery needs its recognized prefix.
  (pi.on as any)("message_end", (event: any, ctx: any) =>
    rewriteOverflowMessage(event?.message ?? {}, PROVIDER_ID, ctx?.model?.provider),
  );

  // Pi's cache refresher would send a real extra turn through vibe; decline
  // refreshes for this provider only (other providers keep their decision).
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (ctx.model?.provider === PROVIDER_ID) return { action: "stop" as const };
  });

  pi.registerCommand("vibe-status", {
    description:
      "Show the Vibe account and budget readout: client version, active model, plan, usage and reset",
    handler: async (args, ctx) => {
      activeStatusAbort?.abort();
      const controller = new AbortController();
      activeStatusAbort = controller;
      const incomingSignal = (ctx as any)?.signal as AbortSignal | undefined;
      const forwardAbort = () => controller.abort();
      if (incomingSignal) {
        if (incomingSignal.aborted) controller.abort();
        else incomingSignal.addEventListener("abort", forwardAbort, { once: true });
      }
      try {
        if (args?.trim() === "refresh") {
          notify = (message) => notifyPi(ctx, message);
          let result: { aborted?: boolean; errors?: ReadonlyMap<string, Error> } | undefined;
          try {
            result = await (ctx as any).modelRegistry?.refresh?.({
              providers: [PROVIDER_ID],
              allowNetwork: true,
              force: true,
              signal: controller.signal,
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`pi-mistral-vibe-tether: Mistral Vibe catalog refresh failed: ${message}`, "error");
            return;
          }
          if ((result as any)?.aborted) {
            ctx.ui.notify("pi-mistral-vibe-tether: Mistral Vibe catalog refresh was aborted.", "warning");
            return;
          }
          const failed = (result as any)?.errors as ReadonlyMap<string, Error> | undefined;
          const error = failed && typeof failed.get === "function" ? failed.get(PROVIDER_ID) : undefined;
          if (error) {
            ctx.ui.notify(`pi-mistral-vibe-tether: Mistral Vibe catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`, "error");
            return;
          }
          ctx.ui.notify(`pi-mistral-vibe-tether: Mistral Vibe catalog refreshed (${vibeCatalog().length} models).`, "info");
          return;
        }
        if (allowance) {
          const answer = await allowance.read(true, controller.signal);
          const result = answer.results.find((entry) => entry.target.provider === PROVIDER_ID);
          if (!result) throw new Error("allowance reader returned no result");
          if (result.lastAttempt?.outcome === "cancelled") throw new Error("Request aborted");
          if (
            result.lastAttempt?.outcome === "unavailable" &&
            result.lastAttempt.reason === "logged_out"
          ) {
            const suffix = vibeCatalog().length === 0 ? " No Mistral Vibe models are available until you sign in." : "";
            ctx.ui.notify(`pi-mistral-vibe-tether: Mistral Vibe is not signed in. Run /vibe-login to sign in.${suffix}`, "error");
            return;
          }
          const findings = result.findings;
          const level = findings.some((finding) =>
            ["refresh-failed", "stale", "unbound", "uncertain", "unknown"].includes(finding.code),
          )
            ? "warning"
            : "info";
          // Allowance is rendered only from the scoped reader result. The
          // legacy status line contributes client/model context, never a
          // budget or account readout from another session's lane.
          ctx.ui.notify(`${renderAllowance(result)}\n${cliStatusLine({ ...cliStatus(), account: undefined })}`, level);
          return;
        }
        await queryVibeAccountStatus({ signal: controller.signal });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/login not found|login is not readable/i.test(message)) {
          const suffix = vibeCatalog().length === 0 ? " No Mistral Vibe models are available until you sign in." : "";
          ctx.ui.notify(`pi-mistral-vibe-tether: Mistral Vibe is not signed in. Run /vibe-login to sign in.${suffix}`, "error");
          return;
        }
        ctx.ui.notify(`pi-mistral-vibe-tether: vibe status unavailable: ${message}`, "error");
        return;
      } finally {
        controller.abort();
        if (incomingSignal) incomingSignal.removeEventListener("abort", forwardAbort);
        if (activeStatusAbort === controller) activeStatusAbort = undefined;
      }
      for (const message of takeStartupNotices()) {
        ctx.ui.notify(`pi-mistral-vibe-tether: ${message}`, "warning");
      }
      ctx.ui.notify(cliStatusLine(), "info");
    },
  });

  pi.registerCommand("vibe-login", {
    description: "Sign in to Mistral Vibe in the browser through the official vibe-acp delegated flow",
    handler: async (_args, ctx) => {
      activeLoginAbort?.abort();
      const controller = new AbortController();
      activeLoginAbort = controller;
      const incomingSignal = (ctx as any)?.signal as AbortSignal | undefined;
      const forwardAbort = () => controller.abort();
      if (incomingSignal) {
        if (incomingSignal.aborted) controller.abort();
        else incomingSignal.addEventListener("abort", forwardAbort, { once: true });
      }
      const report = (message: string, level: "info" | "warning" | "error") => {
        if (typeof ctx.ui?.notify === "function") ctx.ui.notify(message, level);
        if (!ctx.hasUI) {
          console[level === "error" ? "error" : level === "warning" ? "warn" : "log"](message);
        }
      };
      let disposeTerminalInput: (() => void) | undefined;
      let sigintHandler: (() => void) | undefined;
      try {
        if (ctx.hasUI && typeof ctx.ui?.onTerminalInput === "function") {
          disposeTerminalInput = ctx.ui.onTerminalInput((data: string) => {
            if (data === "\x03" || data === "\x1b[99;5u" || data === "\x1b") {
              controller.abort();
              return { consume: true };
            }
            return undefined;
          });
        } else if (!ctx.hasUI) {
          sigintHandler = () => controller.abort();
          process.once("SIGINT", sigintHandler);
        }
        const result = await runVibeLogin({
          signal: controller.signal,
          onSignInUrl: ({ signInUrl }) => {
            const hint = [
              "Open this sign-in URL in your browser:",
              signInUrl,
              "Choose the workspace with your Vibe subscription if you have several.",
              "Press Ctrl+C or Esc to cancel.",
            ].join("\n");
            report(hint, "info");
            if (ctx.hasUI && typeof ctx.ui?.setWidget === "function") {
              ctx.ui.setWidget(LOGIN_WIDGET_KEY, ["Mistral Vibe sign-in (Ctrl+C or Esc to cancel):", signInUrl]);
            }
          },
        });
        if (result.status === "completed") {
          const summary = formatLoginAccountSummary(result.account);
          report(`pi-mistral-vibe-tether: ${summary}`, "info");
          if (result.accountError) {
            report(`pi-mistral-vibe-tether: ${result.accountError}`, "warning");
          }
          if (result.budgetWarning) {
            report(`pi-mistral-vibe-tether: ${result.budgetWarning}`, "warning");
          }
        } else if (result.status === "fallback") {
          report(`pi-mistral-vibe-tether: ${result.reason} Run vibe --setup to sign in.`, "warning");
        } else if (result.status === "cancelled") {
          if (result.persisted) {
            report("pi-mistral-vibe-tether: Sign-in credential was already saved; only the optional account readout was cancelled. Previous sessions were retired.", "warning");
          } else {
            report("pi-mistral-vibe-tether: Mistral Vibe sign-in was cancelled.", "warning");
          }
        }
        if (result.status === "completed" || (result.status === "cancelled" && result.persisted === true)) {
          allowance?.invalidate();
          // Sign-in succeeded: force the catalog refresh so the just-saved
          // credential is picked up. A failed refresh reports whether
          // verified models remain for this account.
          try {
            const refreshed = await (ctx as any).modelRegistry?.refresh?.({
              providers: [PROVIDER_ID],
              allowNetwork: true,
              force: true,
              signal: controller.signal,
            });
            const refreshError = (refreshed as any)?.errors as ReadonlyMap<string, Error> | undefined;
            const failed = refreshError && typeof refreshError.get === "function" ? refreshError.get(PROVIDER_ID) : undefined;
            if (failed) {
              const kept = vibeCatalog().length > 0 ? " Existing verified models for this account were kept." : " No Mistral Vibe models are currently available.";
              report(`pi-mistral-vibe-tether: sign-in succeeded but the Mistral Vibe catalog refresh failed: ${failed instanceof Error ? failed.message : String(failed)}${kept}`, "warning");
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const kept = vibeCatalog().length > 0 ? " Existing verified models for this account were kept." : " No Mistral Vibe models are currently available.";
            report(`pi-mistral-vibe-tether: sign-in succeeded but the Mistral Vibe catalog refresh failed: ${message}${kept}`, "warning");
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report(`pi-mistral-vibe-tether: vibe login failed: ${message}`, "error");
      } finally {
        if (typeof disposeTerminalInput === "function") {
          try {
            disposeTerminalInput();
          } catch {
            /* already removed */
          }
        }
        if (sigintHandler) {
          process.removeListener("SIGINT", sigintHandler);
        }
        if (ctx.hasUI && typeof ctx.ui?.setWidget === "function") {
          try {
            ctx.ui.setWidget(LOGIN_WIDGET_KEY, undefined);
          } catch {
            /* widget already gone */
          }
        }
        controller.abort();
        if (incomingSignal) incomingSignal.removeEventListener("abort", forwardAbort);
        if (activeLoginAbort === controller) activeLoginAbort = undefined;
      }
    },
  });

  const retire = async (event: { type: string }) => {
    activeStatusAbort?.abort();
    allowance?.invalidate();
    await retireAllCliProcesses(event.type);
  };
  pi.on("session_start", async (event: { type: string }) => {
    activeStatusAbort?.abort();
    activeLoginAbort?.abort();
    await retire(event);
  });
  pi.on("thinking_level_select", () => {
    cliRequestedThinking = undefined;
  });
  pi.on("model_select", async (event: any, ctx: any) => {
    if (event?.source !== "restore") cliRequestedThinking = undefined;
    await retire(event);
    const provider = event?.model?.provider ?? event?.provider ?? ctx?.model?.provider;
    if (provider === PROVIDER_ID) {
      for (const message of takeStartupNotices()) notify(message);
    }
  });
  pi.on("session_compact", retire);
  pi.on("session_tree", retire);
  pi.on("session_shutdown", async (event: { type: string }) => {
    setActiveRetentionPi(undefined);
    activeStatusAbort?.abort();
    activeLoginAbort?.abort();
    allowance?.invalidate();
    await retireAllCliProcesses(event.type);
    await killAllProcesses();
    await stopHandoffBroker();
  });
  // Shared allowance surfaces are claimed as the last synchronous factory step.
  registerAllowanceSurfaces(pi as any);
}
