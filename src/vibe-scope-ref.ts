import { randomBytes } from "node:crypto";
import type { VibeCatalogScope } from "./model-discovery.js";
import { normalizeEndpoint } from "./model-discovery.js";

/**
 * Opaque local lane identity for provider facts.
 *
 * The reference is random and generation-local: each mint produces a fresh
 * value, so two processes (or two continuity generations in one process)
 * never share a reference merely because their inputs are equal. Callers
 * mint once per generation and reuse that value for the generation's
 * lifetime. No account, workspace or organization identifier is involved,
 * so no private identifier can cross into a fact through this value.
 */
export function vibeScopeRef(): string {
  return `vibe-scope-${randomBytes(12).toString("hex")}`;
}

/** Stable digest of a validated identity scope, used only for local comparison. */
export function vibeScopeDigest(scope: VibeCatalogScope): string {
  return JSON.stringify([
    normalizeEndpoint(scope.endpoint) ?? scope.endpoint,
    scope.accountId,
    scope.workspaceId ?? null,
    scope.organizationId ?? null,
  ]);
}
