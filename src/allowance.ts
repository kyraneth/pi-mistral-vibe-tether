import { randomUUID } from "node:crypto";
import {
  createAllowanceReader,
  isoToEpochMs,
  queryAllowance,
  registerAllowanceSurfaces,
  type AllowanceBinding,
  type AllowancePull,
  type AllowancePullFailure,
  type AllowanceQuery,
  type AllowanceReader,
  type AllowanceReaderHost,
  type Comparison,
  type Lane,
  type Meter,
  type Quota,
  type ReasonCode,
} from "pi-tether-core/allowance";
import { AcpRpcError } from "./acp-client.js";
import {
  DEFAULT_MISTRAL_API_BASE,
  getActiveCatalogScope,
  normalizeEndpoint,
  scopeFromIdentityPayload,
  scopesEqual,
  type VibeCatalogScope,
} from "./model-discovery.js";
import {
  getCliProcess,
  readVibeAllowanceProbe,
  type CliProcess,
  type VibeAccountSnapshot,
} from "./cli-process.js";
import { recordStatus } from "./cli-status.js";
import { hostVibeHomePath, normalizeVibeHomePath } from "./data-dir.js";
import { PROVIDER_ID } from "./event-bridge.js";
import { vibeScopeDigest, vibeScopeRef } from "./vibe-scope-ref.js";

const SOURCE_SCOPE = "vibe-account-read";
const WINDOW_KEY = "vibe-budget";

type Options = {
  /** The active Pi session id, read synchronously at each resolve/dispatch. */
  sessionId?: () => string | undefined;
  /** Effective Mistral endpoint for the active catalog/profile. */
  endpoint?: () => string | undefined;
  /** Effective catalog scope (endpoint + principal) for the active profile. */
  scope?: () => VibeCatalogScope | undefined;
  /** Optional probe source home override, used only by isolated tests. */
  sourceVibeHome?: string;
};

type GenerationMeta = {
  kind: "bound" | "probe";
  endpoint: string;
  cli?: CliProcess;
  digest?: string;
};

type AdapterState = {
  key: string;
  generation: string;
  lane: Lane;
  digest?: string;
  kind: "bound" | "probe";
};

type ParsedSnapshot =
  | { failure: AllowancePullFailure }
  | {
      failure?: undefined;
      uncertainty: ReasonCode[];
      identityScope?: VibeCatalogScope;
      paygEnabled: boolean | null;
      windows: { complete: boolean; rows: Meter[] } | null;
      rawStatus?: string;
      account: Record<string, unknown>;
      budgetRaw: unknown;
    };

/** Create the Vibe allowance reader and attach its public surfaces. */
export function createVibeAllowance(pi: AllowanceReaderHost, options: Options = {}) {
  const endpointOf = () => normalizeEndpoint(options.endpoint?.()) ?? DEFAULT_MISTRAL_API_BASE;
  const catalogScopeOf = (): VibeCatalogScope | undefined => options.scope?.() ?? getActiveCatalogScope();
  let current: AdapterState | undefined;
  // Continuity learned from a probe identity read. `catalogDigest` is the
  // catalog principal in force when it was learned: a probe principal
  // learned under an older catalog principal is stale once the catalog
  // principal moves on, and must not override the newer expectation.
  let probeSeen: { endpoint: string; digest: string; catalogDigest?: string } | undefined;
  let boundObserved = new WeakMap<object, VibeCatalogScope>();
  const connectionIds = new WeakMap<object, string>();
  const meta = new Map<string, GenerationMeta>();
  let reader: AllowanceReader | undefined;

  const connectionId = (cli: object): string => {
    let id = connectionIds.get(cli);
    if (!id) {
      id = randomUUID();
      connectionIds.set(cli, id);
    }
    return id;
  };

  const endpointNow = () => endpointOf();

  const liveCatalogDigest = (): string | undefined => {
    const scope = catalogScopeOf();
    return scope ? vibeScopeDigest(scope) : undefined;
  };

  /** The effective source Vibe home a probe read would link the login from. */
  const sourceHomeNow = (): string =>
    options.sourceVibeHome ? normalizeVibeHomePath(options.sourceVibeHome) : hostVibeHomePath();

  /**
   * The probe continuity still valid for this endpoint and catalog
   * principal. A principal seen on another endpoint never counts here,
   * and a principal learned under a previous catalog principal is stale
   * once the catalog moves to a different one (unless they already agree).
   */
  function effectiveProbeSeen(
    endpoint: string,
    catalogDigest: string | undefined,
  ): { endpoint: string; digest: string; catalogDigest?: string } | undefined {
    if (!probeSeen || probeSeen.endpoint !== endpoint) return undefined;
    if (
      catalogDigest !== undefined &&
      probeSeen.digest !== catalogDigest &&
      probeSeen.catalogDigest !== catalogDigest
    ) {
      return undefined;
    }
    return probeSeen;
  }

  function setCurrent(state: AdapterState): void {
    if (current && current.generation !== state.generation) meta.delete(current.generation);
    current = state;
  }

  function clearCurrent(): void {
    if (current) meta.delete(current.generation);
    current = undefined;
  }

  function resetAdapter(): void {
    clearCurrent();
    meta.clear();
    probeSeen = undefined;
    boundObserved = new WeakMap();
  }

  function mintLane(verified: boolean, basis: Lane["bindingBasis"]): Lane {
    return {
      selector: null,
      scopeRef: vibeScopeRef(),
      binding: verified ? "verified" : "unverified",
      bindingBasis: verified ? basis : "none",
    };
  }

  function resolve(): AllowanceBinding {
    const endpoint = endpointNow();
    const catalogScope = catalogScopeOf();
    const catalogDigest = catalogScope ? vibeScopeDigest(catalogScope) : undefined;
    const sessionId = options.sessionId?.();
    let cli = sessionId ? getCliProcess(sessionId) : undefined;
    if (cli && (!cli.alive || cli.retired)) cli = undefined;

    if (cli) {
      const observed = boundObserved.get(cli) ?? cli.attestedScope;
      if (observed && normalizeEndpoint(observed.endpoint) !== endpoint) {
        // The active endpoint no longer matches this session's verified lane.
        cli = undefined;
      } else if (observed && catalogScope && !scopesEqual(observed, catalogScope)) {
        // The catalog principal moved on: this parked session belongs to the
        // previous principal and must not answer for the new one.
        cli = undefined;
      }
      if (cli) {
        const observedDigest = observed ? vibeScopeDigest(observed) : undefined;
        const verified = observedDigest !== undefined;
        const key = `bound|${connectionId(cli)}|${endpoint}|${observedDigest ?? "unverified"}|${catalogDigest ?? "-"}`;
        if (current && current.kind === "bound" && current.key === key) {
          return { lane: { ...current.lane }, generation: current.generation };
        }
        const lane = mintLane(verified, "same-session");
        const generation = randomUUID();
        setCurrent({ key, generation, lane, digest: observedDigest, kind: "bound" });
        meta.set(generation, { kind: "bound", endpoint, cli, digest: observedDigest });
        return { lane: { ...lane }, generation };
      }
    }

    const seen = effectiveProbeSeen(endpoint, catalogDigest);
    const probeDigest = seen?.digest;
    const verified = catalogDigest !== undefined || probeDigest !== undefined;
    const key = `probe|${endpoint}|${catalogDigest ?? "-"}|${probeDigest ?? "-"}|${sourceHomeNow()}`;
    if (current && current.kind === "probe" && current.key === key) {
      return { lane: { ...current.lane }, generation: current.generation };
    }
    const lane = mintLane(verified, "same-config-home");
    const generation = randomUUID();
    // A probe principal learned under the catalog principal now in force
    // (the post-switch continuity) outranks the catalog expectation;
    // otherwise the current catalog principal is the expectation and a
    // stale probe principal must not override it.
    const digest =
      seen && seen.catalogDigest === catalogDigest ? probeDigest : (catalogDigest ?? probeDigest);
    setCurrent({ key, generation, lane, digest, kind: "probe" });
    meta.set(generation, { kind: "probe", endpoint, digest });
    return { lane: { ...lane }, generation };
  }

  function failure(
    at: number,
    outcome: AllowancePullFailure["outcome"],
    reason: ReasonCode,
  ): AllowancePullFailure {
    return { at, outcome, reason };
  }

  function classifyReadError(error: unknown, signal: AbortSignal, at: number): AllowancePullFailure {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      return failure(at, "cancelled", "cancelled");
    }
    if (error instanceof AcpRpcError) {
      if (error.code === -32000) return failure(at, "unavailable", "logged_out");
      if (error.code === -31001) return failure(at, "unavailable", "read_throttled");
      if (error.code === -32002) return failure(at, "cancelled", "cancelled");
      if (error.code === -32603 && (error as any).data?.reason === "permission_denied") {
        return failure(at, "unavailable", "permission_denied");
      }
      return failure(at, "failed", "read_failed");
    }
    const message = error instanceof Error ? error.message : "";
    if (/login not found/i.test(message)) return failure(at, "unavailable", "logged_out");
    if (/login is not readable/i.test(message)) {
      return failure(at, "unavailable", "permission_denied");
    }
    if (/STOP, retain the private config/i.test(message)) {
      return failure(at, "failed", "read_failed");
    }
    return failure(at, "failed", "read_failed");
  }

  /** Parse one vendor snapshot into portable fields (or a classified failure). */
  function parseSnapshot(snapshot: VibeAccountSnapshot, endpoint: string): ParsedSnapshot {
    const at = Date.now();
    if (
      typeof snapshot.account !== "object" ||
      snapshot.account === null ||
      Array.isArray(snapshot.account)
    ) {
      return { failure: failure(at, "failed", "invalid_field") };
    }
    const account = snapshot.account as Record<string, unknown>;
    const rawStatus = account.status;
    if (typeof rawStatus === "string") {
      const status = rawStatus.toLowerCase();
      if (status === "unauthorized" || status === "missing_key") {
        return { failure: failure(at, "unavailable", "logged_out") };
      }
      if (status === "unavailable") {
        return { failure: failure(at, "unavailable", "source_unavailable") };
      }
    }
    const recognizedKeys = [
      "status",
      "budget",
      "plan",
      "planOffer",
      "plan_offer",
      "rateLimitAction",
      "rate_limit_action",
      "apiKey",
      "api_key",
      "keyScope",
      "accessScope",
    ];
    if (!recognizedKeys.some((key) => key in account)) {
      return { failure: failure(at, "failed", "invalid_field") };
    }

    const uncertainty: ReasonCode[] = ["clock_first_receipt"];
    const identityScope = scopeFromIdentityPayload(snapshot.identity, endpoint);
    if (!identityScope) {
      uncertainty.push("missing_identity", "unverified_binding");
    }

    let paygEnabled: boolean | null = null;
    let windows: { complete: boolean; rows: Meter[] } | null = null;
    const budgetRaw = account.budget;
    if (budgetRaw === undefined || budgetRaw === null) {
      uncertainty.push("missing_field");
    } else if (typeof budgetRaw !== "object" || Array.isArray(budgetRaw)) {
      uncertainty.push("invalid_field");
    } else {
      const budget = budgetRaw as Record<string, unknown>;
      let usedPercent: number | null = null;
      let resetsAt: number | null = null;
      let resetSource: "vendor-absolute" | "none" = "none";
      const usage = budget.usagePercentage;
      if (usage === undefined) uncertainty.push("missing_field");
      else if (typeof usage !== "number" || !Number.isFinite(usage) || usage < 0) {
        uncertainty.push("invalid_field");
      } else {
        // Vibe reports this field already on the 0-100 percent scale.
        usedPercent = usage;
      }
      const resetRaw = budget.resetAt;
      if (resetRaw === undefined) uncertainty.push("missing_field");
      else if (resetRaw === null) {
        // Explicitly absent reset: no reset source, no invented interval.
      } else if (typeof resetRaw !== "string") {
        uncertainty.push("invalid_field");
      } else {
        const parsed = isoToEpochMs(resetRaw);
        if (parsed === null) uncertainty.push("invalid_field");
        else {
          resetsAt = parsed;
          resetSource = "vendor-absolute";
        }
      }
      const payg = budget.paygEnabled;
      if (payg === undefined) uncertainty.push("missing_field");
      else if (typeof payg !== "boolean") uncertainty.push("invalid_field");
      else paygEnabled = payg;

      windows = {
        complete: true,
        rows: [
          {
            key: WINDOW_KEY,
            pool: null,
            kind: "unknown",
            models: null,
            surface: null,
            applicability: "applies",
            durationMins: null,
            resetsAt,
            resetSource,
            anchor: null,
            usedPercent,
            usedCount: null,
            remainingPercent: null,
            remainingCount: null,
            limit: null,
            unit: null,
            severity: "unknown",
          },
        ],
      };
    }

    return {
      uncertainty,
      identityScope,
      paygEnabled,
      windows,
      rawStatus: typeof rawStatus === "string" ? rawStatus : undefined,
      account,
      budgetRaw,
    };
  }

  function makeQuota(
    parsed: Exclude<ParsedSnapshot, { failure: AllowancePullFailure }>,
    lane: Lane,
    uncertainty: ReasonCode[],
  ): Quota {
    const at = Date.now();
    return {
      schema: "pi-provider-quota/v1",
      observationId: randomUUID(),
      provider: PROVIDER_ID,
      lane: { ...lane },
      receivedAt: at,
      uncertainty: [...new Set(uncertainty)],
      method: "rpc-read",
      sourceKind: "refreshed",
      clock: { observedAt: at, basis: "first-receipt", precision: "ms" },
      sourceScope: SOURCE_SCOPE,
      sequence: null,
      windows: parsed.windows,
      credits: null,
      paygEnabled: parsed.paygEnabled,
      refusalRef: null,
    };
  }

  /**
   * The new principal's reading, discovered by a read that started under
   * another principal. Returned to core as a discovered observation: core
   * records it once with the initiating read's capture and never reduces it
   * into the old lane. It carries a fresh unverified lane, never the old one.
   */
  function discoveredSwitchQuota(
    parsed: Exclude<ParsedSnapshot, { failure: AllowancePullFailure }>,
  ): Quota {
    const lane: Lane = {
      selector: null,
      scopeRef: vibeScopeRef(),
      binding: "unverified",
      bindingBasis: "none",
    };
    return makeQuota(parsed, lane, [...parsed.uncertainty, "unverified_binding"]);
  }

  /**
   * A probe-validated generation ends at logout: drop the learned probe
   * principal so a later sign-in (same or different account) starts a
   * new generation instead of being judged against the logged-out
   * principal. Core retires the lane's current rows for the classified
   * logged_out failure itself and keeps that reason.
   */
  function noteLoggedOut(binding: AllowanceBinding, metaForGeneration: GenerationMeta): void {
    // Probe or live session alike, logout ends the principal's continuity.
    if (metaForGeneration.kind === "probe") probeSeen = undefined;
    else if (metaForGeneration.cli) boundObserved.delete(metaForGeneration.cli);
    // End the logged-out generation now: the next read starts a new one with
    // a new scopeRef. Core's settle sees the moved lane and keeps logged_out.
    if (current?.generation === binding.generation) clearCurrent();
  }

  function mapSnapshot(
    snapshot: VibeAccountSnapshot,
    binding: AllowanceBinding,
    metaForGeneration: GenerationMeta,
  ): AllowancePull {
    const at = Date.now();
    const endpoint = metaForGeneration.endpoint;
    const parsed = parseSnapshot(snapshot, endpoint);
    if (parsed.failure) {
      if (parsed.failure.reason === "logged_out") noteLoggedOut(binding, metaForGeneration);
      return parsed.failure;
    }

    const identityScope = parsed.identityScope;
    const digest = identityScope ? vibeScopeDigest(identityScope) : undefined;
    const expected = metaForGeneration.digest;
    const stillCurrent = current !== undefined && current.generation === binding.generation;

    let switched = false;
    if (identityScope && digest) {
      if (metaForGeneration.kind === "probe") {
        // The generation's expected principal decides, whatever the probe
        // history holds: a principal seen on another endpoint (or under
        // an older catalog principal) must not skip this mismatch check.
        // Only an unproven generation falls back to the seen principal.
        if (expected) {
          switched = expected !== digest;
        } else if (probeSeen && probeSeen.digest !== digest) {
          switched = true;
        }
      } else if (expected && expected !== digest) {
        switched = true;
      }
    }

    if (switched) {
      // Principal changed inside the same connection or probe lane: the old
      // lane is superseded, and the new reading goes to core as discovered.
      const discovered = discoveredSwitchQuota(parsed);
      if (metaForGeneration.kind === "bound" && metaForGeneration.cli && identityScope) {
        boundObserved.set(metaForGeneration.cli, identityScope);
      }
      if (metaForGeneration.kind === "probe" && digest) {
        probeSeen = { endpoint, digest, catalogDigest: liveCatalogDigest() };
      }
      clearCurrent();
      return { result: failure(at, "unavailable", "superseded"), discovered: [discovered] };
    }

    if (!stillCurrent) {
      // The read was invalidated or replaced while in flight.
      return failure(at, "unavailable", "superseded");
    }

    if (identityScope && digest && !expected && current) {
      // First positive continuity proof for this lane: learn it so resolve
      // at cache use and at dispatch keeps the same generation.
      const catalogScope = catalogScopeOf();
      const cur = current;
      if (metaForGeneration.kind === "bound" && metaForGeneration.cli) {
        boundObserved.set(metaForGeneration.cli, identityScope);
        cur.key = `bound|${connectionId(metaForGeneration.cli)}|${endpoint}|${digest}|${catalogScope ? vibeScopeDigest(catalogScope) : "-"}`;
      } else if (metaForGeneration.kind === "probe") {
        probeSeen = { endpoint, digest, catalogDigest: liveCatalogDigest() };
        cur.key = `probe|${endpoint}|${catalogScope ? vibeScopeDigest(catalogScope) : "-"}|${digest}|${sourceHomeNow()}`;
      }
      cur.digest = digest;
      metaForGeneration.digest = digest;
    }

    const quota = makeQuota(parsed, binding.lane, parsed.uncertainty);

    // Safe account summary metadata for /vibe-status; never identity fields.
    // (The allowance path renders only the scoped result; this legacy record
    // serves the fallback status path and is allowlist-sanitized there.)
    if (typeof parsed.rawStatus === "string") {
      const { account } = parsed;
      const plan = account.plan && typeof account.plan === "object" ? (account.plan as Record<string, unknown>) : {};
      const apiKey = account.apiKey && typeof account.apiKey === "object" ? (account.apiKey as Record<string, unknown>) : {};
      recordStatus({
        account: {
          status: parsed.rawStatus,
          planName: typeof plan.name === "string" ? plan.name : undefined,
          planTitle: typeof plan.title === "string" ? plan.title : undefined,
          planKind: typeof plan.kind === "string" ? plan.kind : undefined,
          usagePercentage: typeof (parsed.budgetRaw as any)?.usagePercentage === "number" ? (parsed.budgetRaw as any).usagePercentage : undefined,
          resetAt: typeof (parsed.budgetRaw as any)?.resetAt === "string" ? (parsed.budgetRaw as any).resetAt : undefined,
          paygEnabled: parsed.paygEnabled ?? undefined,
          keyScope: typeof account.keyScope === "string" ? account.keyScope : typeof apiKey.scope === "string" ? apiKey.scope : undefined,
          accessScope: typeof account.accessScope === "string" ? account.accessScope : typeof apiKey.accessScope === "string" ? apiKey.accessScope : undefined,
        },
      });
    }
    return quota;
  }

  async function pull(binding: AllowanceBinding, signal: AbortSignal): Promise<AllowancePull> {
    const start = Date.now();
    if (signal.aborted) return failure(start, "cancelled", "cancelled");
    const metaForGeneration = meta.get(binding.generation);
    if (!metaForGeneration) return failure(start, "cancelled", "cancelled");
    let snapshot: VibeAccountSnapshot;
    try {
      if (metaForGeneration.kind === "bound") {
        const cli = metaForGeneration.cli;
        if (!cli || !cli.alive || cli.retired) {
          return failure(Date.now(), "unavailable", "source_unavailable");
        }
        snapshot = await cli.readAllowanceSnapshot({ signal });
      } else {
        snapshot = await readVibeAllowanceProbe({
          signal,
          sourceVibeHome: options.sourceVibeHome,
        });
      }
    } catch (error) {
      const classified = classifyReadError(error, signal, Date.now());
      if (classified.reason === "logged_out") noteLoggedOut(binding, metaForGeneration);
      return classified;
    }
    if (signal.aborted) return failure(Date.now(), "cancelled", "cancelled");
    return mapSnapshot(snapshot, binding, metaForGeneration);
  }

  function compare(previous: Quota, next: Quota): Comparison {
    const a = previous.clock?.basis === "unknown" ? null : previous.clock?.observedAt;
    const b = next.clock?.basis === "unknown" ? null : next.clock?.observedAt;
    if (typeof a !== "number" || typeof b !== "number") return "unknown";
    if (b > a) return "newer";
    if (b < a) return "older";
    return "equal";
  }

  reader = createAllowanceReader(pi, {
    provider: PROVIDER_ID,
    resolve,
    pull,
    compare,
  });
  const created = reader;

  return {
    reader: created,
    read(refresh = true, signal?: AbortSignal): Promise<AllowanceQuery> {
      return queryAllowance(pi, {
        targets: [{ provider: PROVIDER_ID }],
        refresh,
        signal,
      });
    },
    invalidate(): void {
      resetAdapter();
      created.invalidate();
    },
  };
}

export { registerAllowanceSurfaces };
export type VibeAllowance = ReturnType<typeof createVibeAllowance>;
