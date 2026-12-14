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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { streamViaAcp } from "./src/provider.js";
import { modelSpecFor, parseCliRequestedThinking, vibeCatalog } from "./src/catalog.js";
import { createVibeProvider, getActiveCatalogScope, queryVibeCatalog } from "./src/model-discovery.js";
import { cliStatusLine, formatLoginAccountSummary, recordStatus } from "./src/cli-status.js";
import { LOGIN_WIDGET_KEY, runVibeLogin } from "./src/vibe-login.js";
import { addStartupNotice, takeStartupNotices } from "./src/startup-notices.js";
import { killAllProcesses, validateCliPresence } from "./src/process-manager.js";
import { stopHandoffBroker } from "./src/handoff-broker.js";
import { cleanupRuntimeDir } from "./src/runtime-dir.js";
import { queryVibeAccountStatus, retireAllCliProcesses } from "./src/cli-process.js";
import { rewriteOverflowMessage } from "./src/overflow.js";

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
  registerTetherUsage(pi, PROVIDER_ID);
  let notify: (message: string) => void = (message) => notifyPi(undefined, message);
  let recordDisclosure: ((entry: any) => void) | undefined;
  let activePiSessionId: string | undefined;
  let activeStatusAbort: AbortController | undefined;
  let activeLoginAbort: AbortController | undefined;
  let activeNativeSurface: NativeSearchSurface | undefined;
  let activeModelRegistry: { refresh?: (opts: any) => Promise<any> } | undefined;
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
    return streamViaAcp(model, context, {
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
    });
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
    activeStatusAbort?.abort();
    activeLoginAbort?.abort();
    await retire(event);
    await killAllProcesses();
    await stopHandoffBroker();
  });
}
