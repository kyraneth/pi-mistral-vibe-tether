/**
 * What the last ACP session established, for the `/vibe-status` command.
 *
 * The handshake is observed live; the account readout comes from the
 * transport's own account and identity replies, never from credential bytes.
 */

import { PERMANENT_ROUTE_FACTS, STRICT_ENV } from "./degradations.js";

export interface VibeAccountInfo {
  planName?: string;
  planTitle?: string;
  usagePercentage?: number;
  resetAt?: string;
  paygEnabled?: boolean;
  keyScope?: string;
  accessScope?: string;
  status?: string;
  planKind?: string;
  planOfferKind?: string;
}

/**
 * The only account fields legacy status may carry. Identity fields (account
 * id/email/names, workspace and organization ids and names) and key preview
 * material are stripped at ingress here, by allowlist, never by filtering
 * rendered output.
 */
const ACCOUNT_INFO_KEYS = [
  "planName",
  "planTitle",
  "usagePercentage",
  "resetAt",
  "paygEnabled",
  "keyScope",
  "accessScope",
  "status",
  "planKind",
  "planOfferKind",
] as const;

function sanitizeAccountInfo(account: VibeAccountInfo | undefined): VibeAccountInfo | undefined {
  if (!account || typeof account !== "object") return undefined;
  const clean: VibeAccountInfo = {};
  for (const key of ACCOUNT_INFO_KEYS) {
    const value = account[key];
    if (value !== undefined) (clean as Record<string, unknown>)[key] = value;
  }
  return clean;
}

export interface CliStatus {
  binary?: string;
  agentVersion?: string;
  agentName?: string;
  offeredModels?: string[];
  configured?: { model: string; effort?: string };
  loginLinked?: boolean;
  account?: VibeAccountInfo;
  usageNotice?: string;
  lastRetirement?: string[];
  lastError?: string;
}

const status: CliStatus = {};

export function recordStatus(patch: Partial<CliStatus>): void {
  const { account, ...rest } = patch;
  Object.assign(status, rest);
  if ("account" in patch) status.account = sanitizeAccountInfo(account);
}

export function cliStatus(): CliStatus {
  return { ...status };
}

export function resetStatusForTests(): void {
  for (const key of Object.keys(status)) delete (status as any)[key];
}

/** One human-readable block for `/vibe-status`. */
export function cliStatusLine(s: CliStatus = cliStatus()): string {
  const lines = [
    `binary: ${s.binary ?? "unknown"}`,
    `vibe-acp: ${s.agentVersion ?? "not observed in this Pi process yet"}`,
    `agent: ${s.agentName ?? "not observed"}`,
    `offered models: ${s.offeredModels?.length ? s.offeredModels.join(", ") : "not observed"}`,
    `configured: ${s.configured ? `${s.configured.model}${s.configured.effort ? ` / effort ${s.configured.effort}` : ""}` : "not observed"}`,
    `login: ${s.loginLinked ? "official login linked by reference" : "not observed"}`,
  ];
  if (s.account) {
    const account = s.account;
    if (account.planName !== undefined || account.planTitle !== undefined) {
      lines.push(
        `plan: ${account.planName ?? "unknown"}${account.planTitle ? ` (${account.planTitle})` : ""}`,
      );
    }
    if (account.usagePercentage !== undefined) {
      lines.push(
        `vibe budget usage: ${account.usagePercentage}%${account.resetAt ? ` (resets ${account.resetAt})` : ""}`,
      );
    }
    if (account.paygEnabled !== undefined) {
      lines.push(`payg enabled: ${account.paygEnabled ? "yes" : "no"}`);
    }
    if (account.keyScope) lines.push(`key scope: ${account.keyScope}`);
    if (account.accessScope) lines.push(`access scope: ${account.accessScope}`);
  }
  if (s.usageNotice) lines.push(`usage notice: ${s.usageNotice}`);
  if (s.lastRetirement?.length) lines.push(`last retirement: ${s.lastRetirement.join(", ")}`);
  if (s.lastError) lines.push(`last error: ${s.lastError}`);
  lines.push(`route facts (log-only; set ${STRICT_ENV}=1 to refuse):`);
  for (const fact of PERMANENT_ROUTE_FACTS) lines.push(`- ${fact}`);
  return lines.join("\n");
}

function isFreePlanName(planName: string | undefined): boolean {
  if (!planName) return false;
  const normalized = planName.trim().toUpperCase();
  return normalized === "FREE" || normalized === "F" || normalized.startsWith("FREE ") || normalized.startsWith("FREE-") || normalized.startsWith("FREE_");
}

/**
 * Plain warning when the signed-in account shows no Vibe budget, or nothing
 * when a budget is present. Metadata only; never includes key material.
 */
export function vibeBudgetWarning(account?: VibeAccountInfo): string | undefined {
  if (account?.usagePercentage !== undefined) return undefined;
  if (
    account?.planKind === "chat" &&
    account.planName &&
    account.planName.trim().toUpperCase() !== "FREE" &&
    !account.planOfferKind &&
    account.status !== "unauthorized" &&
    account.status !== "missing_key" &&
    account.status !== "unavailable"
  ) {
    return undefined;
  }
  if (!account?.planKind && !account?.planOfferKind) {
    const combined = `${account?.planName ?? ""} ${account?.planTitle ?? ""}`.toUpperCase();
    const hasFreeOrApi = /\bFREE\b/.test(combined) || /\bAPI\b/.test(combined) || /\bSCALE\b/.test(combined);
    const hasPaid = /\bPRO\b/.test(combined) || /\bSTUDENT\b/.test(combined) || /\bTEAM\b/.test(combined) || /\bEDU\b/.test(combined) || /\bINDIVIDUAL\b/.test(combined);
    if (hasPaid && !hasFreeOrApi) return undefined;
  }
  let reason: string;
  if (account?.status === "missing_key" || account?.status === "unauthorized" || account?.status === "unavailable") {
    reason = `account status is ${account.status} (missing or unavailable)`;
  } else if (isFreePlanName(account?.planName) || isFreePlanName(account?.planTitle)) {
    reason = "this is a Free plan, which has no Vibe budget";
  } else if (account?.planKind === "api" || account?.keyScope === "workspace" || account?.planOfferKind === "switch_api_key") {
    reason = "this is an API plan, which is separate from a Vibe subscription";
  } else if (account?.planKind === "chat" && account?.planOfferKind) {
    reason = `this plan needs ${account.planOfferKind} before it has a Vibe budget`;
  } else if (!account) {
    reason = "no account budget was reported";
  } else if (account?.planName || account?.planTitle) {
    reason = `plan ${account.planName ?? account.planTitle} has no Vibe budget`;
  } else {
    reason = "this plan or workspace has no Vibe budget";
  }
  return `This plan or workspace does not appear to have a Vibe budget (${reason}). If you have multiple workspaces, run /vibe-login again and choose the workspace with your Vibe subscription.`;
}

/** Clean post-login account summary. Never includes key or preview material. */
export function formatLoginAccountSummary(account?: VibeAccountInfo): string {
  if (!account) return "Signed in. Account details are unavailable in this Pi process yet.";
  const lines: string[] = [];
  if (account.planName !== undefined || account.planTitle !== undefined) {
    lines.push(`plan: ${account.planName ?? "unknown"}${account.planTitle ? ` (${account.planTitle})` : ""}${account.planKind ? ` [${account.planKind}]` : ""}`);
  }
  if (account.status) lines.push(`status: ${account.status}`);
  if (account.keyScope) lines.push(`key scope: ${account.keyScope}`);
  if (account.accessScope) lines.push(`access scope: ${account.accessScope}`);
  if (account.usagePercentage !== undefined) {
    lines.push(`vibe budget usage: ${account.usagePercentage}%${account.resetAt ? ` (resets ${account.resetAt})` : ""}`);
  }
  if (account.paygEnabled !== undefined) lines.push(`payg enabled: ${account.paygEnabled ? "yes" : "no"}`);
  if (lines.length === 0) return "Signed in.";
  return lines.join("\n");
}
