/**
 * The model catalog Pi registers for the Vibe provider.
 *
 * Pi owns compaction, so the registered window stays a fixed 16,000 tokens
 * ahead of the server's own auto-compaction threshold. The server threshold
 * itself follows the product bounds: an explicit catalog threshold when
 * offered, otherwise a derived default clamped into the product range.
 * Effort levels are exactly what the server offers for the model; an
 * unsupported request is a refusal, never a silent clamp.
 */

import type { TetherCostBasis } from "pi-tether-core/usage";

/** Effort levels in the order the server advertises them. */
export const VIBE_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export type VibeEffort = (typeof VIBE_EFFORTS)[number];

/** Pi stays this many tokens ahead of the server's auto-compaction threshold. */
export const PI_COMPACTION_HEADROOM_TOKENS = 16_000;

/** The provider id registered with Pi (also owned by `./event-bridge.js`). */
export const PROVIDER_ID = "mistral-vibe" as const;

/** Pi thinking levels, in the order Pi advertises them. */
const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/** Pi flags that consume the following argv token as their value. */
const VALUE_TAKING_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "-n",
  "-t",
  "-xt",
  "--api-key",
  "--append-system-prompt",
  "--base-directory",
  "--credentials",
  "--ctx-size",
  "--cwd",
  "--exclude-tools",
  "--export",
  "--extension",
  "--extensions",
  "--input",
  "--mode",
  "--model",
  "--models",
  "--name",
  "--output",
  "--prefix",
  "--prompt-template",
  "--provider",
  "--session",
  "--session-dir",
  "--session-id",
  "--skill",
  "--system-prompt",
  "--theme",
  "--thinking",
  "--tools",
  "--tui-mode",
  "--use-theme",
]);

function isPiThinkingLevel(value: string): value is PiThinkingLevel {
  return (PI_THINKING_LEVELS as readonly string[]).includes(value);
}

/** The thinking level embedded in a model selector of the form `<id>:<level>`, if valid. */
function thinkingFromModelSelector(selector: string): string | undefined {
  const colon = selector.lastIndexOf(":");
  if (colon < 0) return undefined;
  const suffix = selector.slice(colon + 1).trim().toLowerCase();
  return isPiThinkingLevel(suffix) ? suffix : undefined;
}

/**
 * The thinking level Pi was started with, if any: an explicit `--thinking`
 * wins over a `--model <id>:<level>` suffix. Scanning stops at `--`, and
 * value-taking flags are skipped with their value so a value that happens
 * to spell a level is never mistaken for a thinking request.
 */
export function parseCliRequestedThinking(argv: readonly string[]): string | undefined {
  let requested: string | undefined;
  let fromModel: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (!token.startsWith("--")) {
      // Short value-taking flags (`-e`, `-n`, `-t`, `-xt`) consume the next
      // token so a value that spells a level or `--thinking` is not parsed.
      const shortEquals = token.indexOf("=");
      const shortFlag = shortEquals >= 0 ? token.slice(0, shortEquals) : token;
      if (shortEquals < 0 && VALUE_TAKING_FLAGS.has(shortFlag)) i++;
      continue;
    }
    const equals = token.indexOf("=");
    const flag = equals >= 0 ? token.slice(0, equals) : token;
    const inline = equals >= 0 ? token.slice(equals + 1) : undefined;
    if (flag === "--thinking") {
      const value = inline ?? argv[i + 1];
      if (value === undefined) break;
      if (inline === undefined) i++;
      const level = value.trim().toLowerCase();
      if (isPiThinkingLevel(level)) requested = level;
      continue;
    }
    if (flag === "--model") {
      const value = inline ?? argv[i + 1];
      if (value === undefined) break;
      if (inline === undefined) i++;
      const level = thinkingFromModelSelector(value);
      if (level !== undefined) fromModel = level;
      continue;
    }
    // Any other value-taking flag consumes its value; `--flag=value` needs none.
    if (inline === undefined && VALUE_TAKING_FLAGS.has(flag)) i++;
  }
  return requested ?? fromModel;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

/**
 * The server's effective auto-compaction threshold for one raw window.
 *
 * Bounds follow the product rule: `minimum = max(min(50k, floor(window/2)), 10k)`,
 * `maximum = window - min(24k, ceil(window/4))`. A positive integer explicit
 * threshold is used after clamping into that range; otherwise the derived
 * default `clamp(min(256k, window - 60k), minimum, maximum)` applies.
 */
export function computeVibeCompactionThreshold(rawContextWindow: number, explicitThreshold?: number | null): number {
  const minimum = Math.max(Math.min(50_000, Math.floor(rawContextWindow / 2)), 10_000);
  const headroom = Math.min(24_000, Math.ceil(rawContextWindow / 4));
  const maximum = rawContextWindow - headroom;
  if (typeof explicitThreshold === "number" && Number.isInteger(explicitThreshold) && explicitThreshold > 0) {
    return clamp(explicitThreshold, minimum, maximum);
  }
  const derived = Math.min(256_000, rawContextWindow - 60_000);
  return clamp(derived, minimum, maximum);
}

/** Pi's registered window: the server threshold less the Pi-ahead headroom. */
export function piAheadContextWindow(rawContextWindow: number, vibeThreshold: number): number {
  return Math.min(rawContextWindow, Math.max(10_000, vibeThreshold - PI_COMPACTION_HEADROOM_TOKENS));
}

export interface VibeModelSpec {
  id: string;
  name: string;
  rawContextWindow: number;
  vibeAutoCompactThreshold: number;
  contextWindow: number;
  maxTokens: number;
  supportsImages: boolean;
  effortLevels: readonly VibeEffort[];
  /**
   * Whether `effortLevels` were observed for this model. Cataloged,
   * fallback and observed specs are known; a model carried only by a
   * session offer that did not name it active is unverified (`false`).
   */
  effortLevelsKnown?: boolean;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costKnown: boolean;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * Notional list rates per 1M tokens, matching the published API catalog.
 * These are API-equivalent figures for budgeting, not subscription charges.
 * Published rates list input, output and cache read; cache write is charged
 * at the cache-read rate. Unlisted models bill at zero here.
 */
export const MISTRAL_LIST_COSTS: Readonly<Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>> = {
  "deepseek-v4-1-flash-1017": { input: 0.3, output: 1.2, cacheRead: 0.007, cacheWrite: 0.007 },
  "mistral-large-4-0": { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0.07 },
  "mistral-medium-latest": { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0.15 },
  "mistral-medium-3.5": { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0.15 },
  "zai-glm-5-3": { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: 0.14 },
  "zai-glm-5-3-flash": { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0.03 },
  "zai-glm-5-3-flash-vibe-free": { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0.03 },
};

/** Whether a published API-equivalent list rate is known for this model id. */
export function isModelCostKnown(modelId: string): boolean {
  return Object.hasOwn(MISTRAL_LIST_COSTS, modelId);
}

/**
 * Reporting status for a spec or id: `"list-price-estimate"` when a list rate
 * is published, `"unavailable"` when the model is unlisted (cost stays at the
 * zero placeholder, but reporting must not present it as a known price).
 */
export function modelCostStatus(specOrId: VibeModelSpec | string): TetherCostBasis {
  if (typeof specOrId === "string") {
    return isModelCostKnown(specOrId) ? "list-price-estimate" : "unavailable";
  }
  return typeof specOrId.costKnown === "boolean"
    ? specOrId.costKnown
      ? "list-price-estimate"
      : "unavailable"
    : isModelCostKnown(specOrId.id)
      ? "list-price-estimate"
      : "unavailable";
}

function specFromRaw(
  id: string,
  name: string,
  rawContextWindow: number,
  explicitThreshold: number | null | undefined,
  maxTokens: number,
  supportsImages: boolean,
  effortLevels: readonly VibeEffort[],
  effortLevelsKnown: boolean = true,
): VibeModelSpec {
  const vibeAutoCompactThreshold = computeVibeCompactionThreshold(rawContextWindow, explicitThreshold);
  return {
    id,
    name,
    rawContextWindow,
    vibeAutoCompactThreshold,
    contextWindow: piAheadContextWindow(rawContextWindow, vibeAutoCompactThreshold),
    maxTokens,
    supportsImages,
    effortLevels,
    effortLevelsKnown,
    cost: MISTRAL_LIST_COSTS[id] ?? ZERO_COST,
    costKnown: Object.hasOwn(MISTRAL_LIST_COSTS, id),
  };
}

function normalizeEffortLevels(raw: unknown): VibeEffort[] {
  const values: unknown[] = Array.isArray(raw) ? [...raw] : raw === undefined || raw === null ? [] : [raw];
  const ordered: VibeEffort[] = [];
  for (const effort of VIBE_EFFORTS) {
    if (values.some((value) => {
      if (typeof value !== "string") return false;
      const normalized = value.trim().toLowerCase() === "none" ? "off" : value.trim().toLowerCase();
      return normalized === effort;
    })) {
      if (!ordered.includes(effort)) ordered.push(effort);
    }
  }
  return ordered;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Specs from a Vibe 3.1.5 `config/read` answer (`ConfigReadResponse.config`).
 * Locked models (`requires` non-null) cannot be run on ACP and are skipped;
 * duplicate ids keep the first occurrence. `complete` is true only when at
 * least one entry is a catalog or admin model, i.e. the account catalog was
 * actually fetched rather than the server's local fallback list.
 */
export function modelsFromAppServerConfig(config: unknown): { models: VibeModelSpec[]; complete: boolean } {
  const rawModels = (config as Record<string, any> | null | undefined)?.models;
  const entries: unknown[] = Array.isArray(rawModels) ? (rawModels as unknown[]) : [];
  const seen = new Set<string>();
  const filtered: Array<{ spec: VibeModelSpec; source?: string }> = [];
  for (const entry of entries) {
    const raw = (entry ?? {}) as Record<string, any>;
    if (raw.requires != null) continue;
    const id = nonEmptyString(raw.alias) ?? nonEmptyString(raw.name);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const name = nonEmptyString(raw.displayName) ?? nonEmptyString(raw.display_name) ?? id;
    const rawContextWindow = positiveInt(raw.maxContextLength ?? raw.max_context_length) ?? 262_144;
    const explicitThreshold = positiveInt(raw.autoCompactThreshold ?? raw.auto_compact_threshold) ?? null;
    const maxTokens = Math.min(262_144, rawContextWindow);
    const supportsImages = raw.supportsImages === true || raw.supports_images === true;
    const rawLevels = raw.thinkingLevels ?? raw.thinking_levels;
    const effortLevelsKnown = Array.isArray(rawLevels);
    const effortLevels = effortLevelsKnown ? normalizeEffortLevels(rawLevels) : [];
    const source = typeof raw.source === "string" ? raw.source : undefined;
    const spec = specFromRaw(id, name, rawContextWindow, explicitThreshold, maxTokens, supportsImages, effortLevels, effortLevelsKnown);
    filtered.push({ spec, source });
  }
  const complete = filtered.length > 0 && filtered.some((e) => e.source === "catalog" || e.source === "admin");
  return { models: filtered.map((e) => e.spec), complete };
}

/**
 * Reconstruct specs from persisted Pi `Model` objects (a `models-store.json`
 * entry or a refresh context's stored models). Only own-provider chat
 * models survive the roundtrip, so fixed-thinking and unverified models
 * stay distinguished across persistence.
 */
export function specsFromPiModels(models: readonly unknown[], providerId: string = PROVIDER_ID): VibeModelSpec[] {
  const specs: VibeModelSpec[] = [];
  for (const entry of models) {
    const m = (entry ?? {}) as Record<string, any>;
    if (m.provider !== providerId) continue;
    if (typeof m.id !== "string" || m.id.length === 0) continue;
    if (m.type !== undefined && m.type !== "chat") continue;
    const id = m.id as string;
    const name = nonEmptyString(m.name) ?? id;
    const map = (m.thinkingLevelMap ?? {}) as Record<string, unknown>;
    const effortLevels = VIBE_EFFORTS.filter((effort) => typeof map[effort] === "string" && (map[effort] as string).length > 0);
    const effortLevelsKnown = typeof m.effortLevelsKnown === "boolean" ? (m.effortLevelsKnown as boolean) : effortLevels.length > 0;
    const supportsImages = Array.isArray(m.input) && (m.input as unknown[]).includes("image");
    const contextWindow = positiveFinite(m.contextWindow) ?? 262_144;
    const maxTokens = positiveFinite(m.maxTokens) ?? contextWindow;
    const rawContextWindow = positiveFinite(m.rawContextWindow) ?? contextWindow + PI_COMPACTION_HEADROOM_TOKENS;
    const vibeAutoCompactThreshold = positiveFinite(m.vibeAutoCompactThreshold) ?? contextWindow + PI_COMPACTION_HEADROOM_TOKENS;
    const listed = MISTRAL_LIST_COSTS[id];
    const rawCost = (m.cost ?? {}) as Record<string, unknown>;
    const cost = listed ?? {
      input: positiveFinite(rawCost.input) ?? 0,
      output: positiveFinite(rawCost.output) ?? 0,
      cacheRead: positiveFinite(rawCost.cacheRead) ?? 0,
      cacheWrite: positiveFinite(rawCost.cacheWrite) ?? 0,
    };
    const costKnown = listed !== undefined ? true : typeof m.costKnown === "boolean" ? (m.costKnown as boolean) : false;
    specs.push({
      id,
      name,
      rawContextWindow,
      vibeAutoCompactThreshold,
      contextWindow,
      maxTokens,
      supportsImages,
      effortLevels,
      effortLevelsKnown,
      cost,
      costKnown,
    });
  }
  return specs;
}

export function thinkingLevelsFromConfigOptions(configOptions: unknown): VibeEffort[] {
  if (!Array.isArray(configOptions)) return [];
  const thinking = (configOptions as any[]).find((option) => option?.id === "thinking");
  if (!thinking || !Array.isArray(thinking.options)) return [];
  return normalizeEffortLevels(thinking.options.map((option: any) => option?.value));
}

export function activeModelIdFromConfigOptions(configOptions: unknown): string | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  const model = (configOptions as any[]).find((option) => option?.id === "model");
  return typeof model?.currentValue === "string" && model.currentValue.length > 0 ? model.currentValue : undefined;
}

export function modelOptionsFromConfigOptions(configOptions: unknown): { id: string; name?: string }[] {
  if (!Array.isArray(configOptions)) return [];
  const model = (configOptions as any[]).find((option) => option?.id === "model");
  if (!model || !Array.isArray(model.options)) return [];
  return model.options
    .filter((option: any) => typeof option?.value === "string" && option.value.length > 0)
    .map((option: any) => ({
      id: option.value as string,
      name: typeof option.name === "string" && option.name.length > 0 ? (option.name as string) : undefined,
    }));
}

/**
 * Build specs from one `session/new` `configOptions` answer. Known specs keep
 * their windows, vision and cost; an unknown id gets the default window.
 * The thinking offer belongs to the active model only: a non-active
 * unknown model is unverified and never inherits the active model's levels.
 */
export function modelsFromConfigOptions(configOptions: unknown, knownSpecs?: readonly VibeModelSpec[]): VibeModelSpec[] {
  const models = modelOptionsFromConfigOptions(configOptions);
  if (models.length === 0) return [];
  const thinkingLevels = thinkingLevelsFromConfigOptions(configOptions);
  const activeId = activeModelIdFromConfigOptions(configOptions) ?? (models.length === 1 ? models[0]!.id : undefined);
  const knownById = new Map<string, VibeModelSpec>();
  for (const spec of knownSpecs ?? []) knownById.set(spec.id, spec);
  return models.map((model) => {
    const isActive = model.id === activeId;
    if (isActive) {
      const known = knownById.get(model.id);
      const effortLevelsKnown = thinkingLevels.length > 0;
      if (known) {
        return {
          ...known,
          id: model.id,
          name: model.name ?? known.name,
          effortLevels: thinkingLevels,
          effortLevelsKnown,
        };
      }
      return specFromRaw(model.id, model.name ?? model.id, 262_144, null, 262_144, false, thinkingLevels, effortLevelsKnown);
    }
    const known = knownById.get(model.id);
    if (known) {
      return {
        ...known,
        id: model.id,
        name: model.name ?? known.name,
      };
    }
    return specFromRaw(model.id, model.name ?? model.id, 262_144, null, 262_144, false, [], false);
  });
}

/** The catalog Pi has registered in this process. Starts empty: no built-ins. */
let catalog: readonly VibeModelSpec[] = [];

export function setVibeCatalog(models: readonly VibeModelSpec[]): void {
  catalog = [...models];
}

export function vibeCatalog(): readonly VibeModelSpec[] {
  return catalog;
}

export function modelSpecFor(modelId: string): VibeModelSpec | undefined {
  return catalog.find((spec) => spec.id === modelId);
}

/** Do not send image blocks on the wire when this model cannot carry them. */
export function assertImageSupport(modelId: string, blocks: readonly { type?: unknown }[]): void {
  if (modelSpecFor(modelId)?.supportsImages === false && blocks.some((block) => block?.type === "image")) {
    throw new Error(`pi-mistral-vibe-tether refused to send image input to ${modelId}: this model is text-only and vibe would drop or reject images.`);
  }
}

/**
 * Pi thinking level to this model's offered effort. `undefined` asks for no
 * level; any other value must be offered or it is a refusal, never a clamp.
 */
export function effortFor(spec: VibeModelSpec, thinkingLevel: string | undefined): VibeEffort | undefined {
  if (thinkingLevel === undefined) return undefined;
  if ((spec.effortLevels as readonly string[]).includes(thinkingLevel)) {
    return thinkingLevel as VibeEffort;
  }
  if (spec.effortLevels.length === 0) {
    throw new Error(`${spec.id} does not offer adjustable thinking levels (fixed by vibe); omit thinking or use off.`);
  }
  throw new Error(
    `${spec.id} does not offer thinking level ${thinkingLevel}; ${spec.id} offers ${spec.effortLevels.join(", ")}. Choose one of those; the tether does not clamp.`,
  );
}

/** Pi's per-model level map: only levels this model actually offers. */
export function thinkingLevelMap(spec: VibeModelSpec): Record<string, string | null> {
  const map: Record<string, string | null> = {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  };
  for (const level of spec.effortLevels) map[level] = level;
  return map;
}

/**
 * Rows for provider registration: first-party list rates are notional
 * API-equivalent spend, not subscription charges. Unlisted models stay at zero.
 */
export function vibeModels(options: { images?: boolean } = {}, specs: readonly VibeModelSpec[] = catalog): any[] {
  return specs.map((spec) => {
    const unverified = spec.effortLevelsKnown === false;
    const fixed = spec.effortLevelsKnown === true && spec.effortLevels.length === 0;
    return {
      id: spec.id,
      name: spec.name,
      provider: PROVIDER_ID,
      api: PROVIDER_ID,
      baseUrl: "pi-mistral-vibe-tether",
      reasoning: unverified ? false : spec.effortLevels.length > 0,
      input: options.images === true && spec.supportsImages ? ["text", "image"] : ["text"],
      cost: spec.costKnown ? spec.cost : ZERO_COST,
      costKnown: spec.costKnown,
      costBasis: modelCostStatus(spec),
      contextWindow: spec.contextWindow,
      maxTokens: spec.maxTokens,
      thinkingLevelMap: unverified
        ? { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null }
        : thinkingLevelMap(spec),
      ...(unverified || fixed ? { effortLevelsKnown: unverified ? false : true } : {}),
    };
  });
}
