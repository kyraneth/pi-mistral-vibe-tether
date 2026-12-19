import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MISTRAL_LIST_COSTS,
  PI_COMPACTION_HEADROOM_TOKENS,
  VIBE_EFFORTS,
  assertImageSupport,
  vibeMaximumCompactionThreshold,
  effortFor,
  isModelCostKnown,
  modelCostStatus,
  modelSpecFor,
  modelsFromAppServerConfig,
  modelsFromConfigOptions,
  parseCliRequestedThinking,
  piAheadContextWindow,
  setVibeCatalog,
  thinkingLevelMap,
  vibeCatalog,
  vibeModels,
  type VibeModelSpec,
} from "../src/catalog.js";
import { readRegularFileNoFollow } from "../src/model-discovery.js";

const LARGE_SPEC: VibeModelSpec = {
  id: "mistral-large-4-0",
  name: "Mistral Large 4.0",
  rawContextWindow: 1_048_576,
  vibeAutoCompactThreshold: 400_000,
  contextWindow: 384_000,
  maxTokens: 262_144,
  supportsImages: true,
  effortLevels: ["low", "medium", "high"],
  effortLevelsKnown: true,
  cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0.07 },
  costKnown: true,
};

const MEDIUM_SPEC: VibeModelSpec = {
  id: "mistral-medium-latest",
  name: "Mistral Medium Latest",
  rawContextWindow: 262_144,
  vibeAutoCompactThreshold: 202_144,
  contextWindow: 186_144,
  maxTokens: 262_144,
  supportsImages: true,
  effortLevels: ["off", "high"],
  effortLevelsKnown: true,
  cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0.15 },
  costKnown: true,
};

const FIXTURES: VibeModelSpec[] = [LARGE_SPEC, MEDIUM_SPEC];

afterEach(() => {
  setVibeCatalog([]);
});

describe("compaction windowing", () => {
  it("stages Vibe's maximum threshold for a 1M window, so Pi sees the served window less headroom", () => {
    // Vibe 3.1.5 threshold_bounds(1_048_576).maximum = 1_048_576 - 24_000.
    expect(vibeMaximumCompactionThreshold(1_048_576)).toBe(1_024_576);
    expect(piAheadContextWindow(1_048_576, 1_024_576)).toBe(1_008_576);
  });

  it("uses the quarter-window headroom on small windows, as Vibe does", () => {
    expect(vibeMaximumCompactionThreshold(262_144)).toBe(238_144);
    expect(piAheadContextWindow(262_144, 238_144)).toBe(222_144);
    // ceil(64_000 / 4) = 16_000 < 24_000.
    expect(vibeMaximumCompactionThreshold(64_000)).toBe(48_000);
  });

  it("ignores the catalog's default threshold when deriving the window", () => {
    const { models } = modelsFromAppServerConfig({
      models: [{ alias: "m", maxContextLength: 1_048_576, autoCompactThreshold: 400_000, source: "catalog" }],
    });
    expect(models[0]).toMatchObject({ vibeAutoCompactThreshold: 1_024_576, contextWindow: 1_008_576 });
  });

  it("keeps the headroom constant honest", () => {
    expect(PI_COMPACTION_HEADROOM_TOKENS).toBe(16_000);
    expect(VIBE_EFFORTS).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
  });
});

describe("effort selection", () => {
  it("maps a supported level through unchanged", () => {
    expect(effortFor(LARGE_SPEC, "high")).toBe("high");
    expect(effortFor(LARGE_SPEC, "low")).toBe("low");
    expect(effortFor(MEDIUM_SPEC, "off")).toBe("off");
    expect(effortFor(MEDIUM_SPEC, "high")).toBe("high");
  });

  it("returns undefined only when Pi asked for no level", () => {
    expect(effortFor(LARGE_SPEC, undefined)).toBeUndefined();
  });

  it("refuses an unsupported level loudly and never clamps", () => {
    expect(() => effortFor(LARGE_SPEC, "xhigh")).toThrow(/xhigh/);
    expect(() => effortFor(LARGE_SPEC, "xhigh")).toThrow(/low.*medium.*high/);
    expect(() => effortFor(LARGE_SPEC, "max")).toThrow(/does not offer thinking level max/);
    try {
      effortFor(LARGE_SPEC, "xhigh");
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as Error).message).toContain("low");
      expect((error as Error).message).toMatch(/clamp/i);
    }
  });

  it("builds a thinking map that advertises only offered levels", () => {
    const map = thinkingLevelMap(LARGE_SPEC);
    expect(map.low).toBe("low");
    expect(map.medium).toBe("medium");
    expect(map.high).toBe("high");
    expect(map.off).toBeNull();
    expect(map.xhigh).toBeNull();
    expect(map.max).toBeNull();
    const mediumMap = thinkingLevelMap(MEDIUM_SPEC);
    expect(mediumMap.off).toBe("off");
    expect(mediumMap.low).toBeNull();
  });
});

describe("image support and catalog rows", () => {
  it("refuses image input for a text-only model", () => {
    const textOnly: VibeModelSpec = {
      id: "zai-glm-5-3",
      name: "zai-glm-5-3",
      rawContextWindow: 262_144,
      vibeAutoCompactThreshold: 202_144,
      contextWindow: 186_144,
      maxTokens: 262_144,
      supportsImages: false,
      effortLevels: ["high"],
      cost: MISTRAL_LIST_COSTS["zai-glm-5-3"] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      costKnown: true,
    };
    setVibeCatalog([textOnly]);
    expect(modelSpecFor("zai-glm-5-3")).toEqual(textOnly);
    expect(() => assertImageSupport("zai-glm-5-3", [{ type: "image" } as never])).toThrow(/zai-glm-5-3/);
    expect(() => assertImageSupport("zai-glm-5-3", [{ type: "text" } as never])).not.toThrow();
  });

  it("does not refuse a vision model or an unknown model id", () => {
    setVibeCatalog(FIXTURES);
    expect(() => assertImageSupport(LARGE_SPEC.id, [{ type: "image" } as never])).not.toThrow();
    expect(() => assertImageSupport("unknown-model", [{ type: "image" } as never])).not.toThrow();
  });

  it("registers rows that carry the Pi-ahead window, vision input and list rates", () => {
    const rows = vibeModels({ images: true }, FIXTURES);
    const large = rows.find((row: any) => row.id === "mistral-large-4-0");
    expect(large).toMatchObject({
      contextWindow: 384_000,
      maxTokens: 262_144,
      input: ["text", "image"],
    });
    expect(large?.cost.input).toBe(0.7);
    const textRows = vibeModels({}, FIXTURES);
    for (const row of textRows) expect(row.input).toEqual(["text"]);
    const medium = rows.find((row: any) => row.id === "mistral-medium-latest");
    expect(medium).toMatchObject({ contextWindow: 186_144, maxTokens: 262_144 });
  });

  it("starts empty with no built-in models", () => {
    setVibeCatalog([]);
    expect(vibeCatalog()).toEqual([]);
    expect(modelSpecFor("mistral-large-4-0")).toBeUndefined();
  });
});

describe("costKnown reporting", () => {
  function specsFromAppConfig(models: unknown[]): VibeModelSpec[] {
    return modelsFromAppServerConfig({ models }).models;
  }

  it("marks a known catalog model with a list-price estimate", () => {
    const specs = specsFromAppConfig([
      {
        alias: "mistral-large-4-0",
        displayName: "Mistral Large 4.0",
        maxContextLength: 1_048_576,
        autoCompactThreshold: 400_000,
        supportsImages: true,
        thinkingLevels: ["low", "medium", "high"],
        requires: null,
        source: "catalog",
      },
    ]);
    expect(specs[0]?.costKnown).toBe(true);
    expect(modelCostStatus(specs[0]!)).toBe("list-price-estimate");
    expect(modelCostStatus("mistral-large-4-0")).toBe("list-price-estimate");
    expect(isModelCostKnown("mistral-large-4-0")).toBe(true);
  });

  it("marks an unlisted model's cost basis unavailable with zero-cost placeholders", () => {
    const specs = specsFromAppConfig([
      {
        alias: "future-model-9",
        displayName: "Future",
        maxContextLength: 262_144,
        supportsImages: true,
        thinkingLevels: ["low"],
        requires: null,
        source: "catalog",
      },
    ]);
    expect(specs[0]?.costKnown).toBe(false);
    expect(modelCostStatus(specs[0]!)).toBe("unavailable");
    expect(modelCostStatus("future-model-9")).toBe("unavailable");
    expect(isModelCostKnown("future-model-9")).toBe(false);
    const rows = vibeModels({}, specs);
    expect(rows[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const fromConfig = modelsFromConfigOptions([
      { id: "model", options: [{ value: "brand-new-model", name: "Brand New Model" }] },
      { id: "thinking", options: [{ value: "low" }] },
    ]);
    expect(fromConfig[0]?.costKnown).toBe(false);
    expect(modelCostStatus(fromConfig[0]!)).toBe("unavailable");
    const configRows = vibeModels({}, fromConfig);
    expect(configRows[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("vibeModels exposes costKnown and costBasis on every registered row", () => {
    const listed = vibeModels({}, FIXTURES);
    for (const row of listed) {
      expect(row.costKnown).toBe(true);
      expect(row.costBasis).toBe("list-price-estimate");
    }
    const unlisted = vibeModels({}, modelsFromConfigOptions([
      { id: "model", options: [{ value: "brand-new-model", name: "Brand New Model" }] },
      { id: "thinking", options: [{ value: "low" }] },
    ]));
    expect(unlisted[0]?.costKnown).toBe(false);
    expect(unlisted[0]?.costBasis).toBe("unavailable");
    expect(unlisted[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});

describe("modelsFromConfigOptions", () => {
  it("builds specs for offered models, preserving known windows, vision and cost", () => {
    const specs = modelsFromConfigOptions(
      [
        {
          id: "model",
          options: [
            { value: "mistral-large-4-0", name: "Mistral Large 4.0" },
            { value: "mistral-medium-latest", name: "Mistral Medium Latest" },
          ],
        },
        { id: "thinking", options: [{ value: "off" }, { value: "high" }] },
      ],
      FIXTURES,
    );
    expect(specs.map((spec) => spec.id)).toEqual(["mistral-large-4-0", "mistral-medium-latest"]);
    const large = specs.find((spec) => spec.id === "mistral-large-4-0")!;
    expect(large.contextWindow).toBe(384_000);
    expect(large.supportsImages).toBe(true);
    expect(large.cost.input).toBe(0.7);
  });

  it("gives an unknown model the default window and the thinking levels", () => {
    const specs = modelsFromConfigOptions([
      { id: "model", options: [{ value: "brand-new-model", name: "Brand New Model" }] },
      { id: "thinking", options: [{ value: "low" }, { value: "high" }] },
    ]);
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({
      id: "brand-new-model",
      rawContextWindow: 262_144,
      vibeAutoCompactThreshold: 238_144,
      contextWindow: 222_144,
      maxTokens: 262_144,
      effortLevels: ["low", "high"],
    });
  });

  it("returns nothing when there is no model option", () => {
    expect(modelsFromConfigOptions(undefined)).toEqual([]);
    expect(modelsFromConfigOptions([])).toEqual([]);
  });
});

describe("modelsFromConfigOptions active-only thinking levels", () => {
  it("applies thinking levels only to the active model", () => {
    const specs = modelsFromConfigOptions([
      {
        id: "model",
        currentValue: "deepseek-v4-1-flash-1017",
        options: [
          { value: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash" },
          { value: "zai-glm-5-3", name: "GLM 5.3" },
        ],
      },
      { id: "thinking", currentValue: "max", options: [{ value: "off" }, { value: "low" }, { value: "high" }, { value: "max" }] },
    ]);
    const deepseek = specs.find((s) => s.id === "deepseek-v4-1-flash-1017");
    const glm = specs.find((s) => s.id === "zai-glm-5-3");
    expect(deepseek?.effortLevels).toEqual(["off", "low", "high", "max"]);
    expect(deepseek?.effortLevelsKnown).toBe(true);
    expect(glm?.effortLevels).toEqual([]);
    expect(glm?.effortLevelsKnown).toBe(false);
    expect(glm?.effortLevels).not.toContain("off");
    const rows = vibeModels({}, specs);
    const glmRow = rows.find((row: any) => row.id === "zai-glm-5-3");
    expect(glmRow?.reasoning).toBe(false);
    expect(glmRow?.thinkingLevelMap.off).toBeNull();
    expect(Object.values(glmRow?.thinkingLevelMap ?? {})).toEqual([null, null, null, null, null, null, null]);
    const deepseekRow = rows.find((row: any) => row.id === "deepseek-v4-1-flash-1017");
    expect(deepseekRow?.thinkingLevelMap.off).toBe("off");
    expect(deepseekRow?.thinkingLevelMap.max).toBe("max");
  });
});

describe("readRegularFileNoFollow", () => {
  const dirs: string[] = [];

  function freshDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  it("reads a regular file", () => {
    const dir = freshDir("t-nofollow-");
    const file = join(dir, "models-store.json");
    writeFileSync(file, "hello");
    expect(readRegularFileNoFollow(file)).toBe("hello");
  });

  it("refuses a symlinked leaf while reading through a symlinked home directory", () => {
    const root = freshDir("t-nofollow-root-");
    const realHome = join(root, "real-home");
    mkdirSync(realHome, { recursive: true });
    const leaf = join(realHome, "models-store.json");
    writeFileSync(leaf, "leaf-contents");
    const linkHome = join(root, "link-home");
    symlinkSync(realHome, linkHome);
    expect(readRegularFileNoFollow(join(linkHome, "models-store.json"))).toBe("leaf-contents");

    const target = join(root, "target.json");
    writeFileSync(target, "target-contents");
    const visitorHome = join(root, "visitor-home");
    mkdirSync(visitorHome, { recursive: true });
    symlinkSync(target, join(visitorHome, "models-store.json"));
    expect(readRegularFileNoFollow(join(visitorHome, "models-store.json"))).toBeUndefined();
    expect(readRegularFileNoFollow(join(root, "missing.json"))).toBeUndefined();
  });
});

describe("parseCliRequestedThinking", () => {
  it("parses --thinking and --model suffixes with explicit-thinking precedence", () => {
    expect(parseCliRequestedThinking(["--thinking", "xhigh"])).toBe("xhigh");
    expect(parseCliRequestedThinking(["--thinking=medium"])).toBe("medium");
    expect(parseCliRequestedThinking(["--thinking", "off"])).toBe("off");
    expect(parseCliRequestedThinking(["--model", "mistral-vibe/deepseek-v4-1-flash-1017:xhigh"])).toBe("xhigh");
    expect(parseCliRequestedThinking(["--model=mistral-vibe/deepseek-v4-1-flash-1017:high"])).toBe("high");
    expect(parseCliRequestedThinking(["--", "--thinking", "xhigh"])).toBeUndefined();
    expect(parseCliRequestedThinking(["--model", "mistral-vibe/deepseek-v4-1-flash-1017:xhigh", "--thinking", "low"])).toBe("low");
    expect(parseCliRequestedThinking(["--thinking", "low", "--model", "mistral-vibe/deepseek-v4-1-flash-1017:xhigh"])).toBe("low");
    expect(parseCliRequestedThinking(["--session", "high", "--thinking", "max"])).toBe("max");
    expect(parseCliRequestedThinking(["--session", "xhigh"])).toBeUndefined();
    expect(parseCliRequestedThinking([])).toBeUndefined();
    expect(parseCliRequestedThinking(["--model", "mistral-vibe/deepseek-v4-1-flash-1017"])).toBeUndefined();
    expect(parseCliRequestedThinking(["--model", "mistral-vibe/deepseek-v4-1-flash-1017:bogus"])).toBeUndefined();
  });
});

describe("list rates follow Mistral's published price table", () => {
  // https://docs.mistral.ai/inference/pricing (Input | Cached input | Output,
  // USD per 1M tokens) and the prompt-caching guide, which bills a request as
  // uncached input + cached input + output with no cache-write charge.
  const published: Record<string, [number, number, number]> = {
    "deepseek-v4-1-flash-1017": [0.3, 0.007, 1.2],
    "mistral-large-4-0": [0.7, 0.07, 2.1],
    "zai-glm-5-3": [1.4, 0.14, 4.4],
    "zai-glm-5-3-flash": [0.15, 0.03, 0.5],
  };

  it.each(Object.entries(published))("%s matches input, cached input and output", (id, [input, cacheRead, output]) => {
    expect(MISTRAL_LIST_COSTS[id]).toMatchObject({ input, cacheRead, output });
  });

  it("declares no cache-write charge for any listed model", () => {
    for (const [id, cost] of Object.entries(MISTRAL_LIST_COSTS)) {
      expect({ id, cacheWrite: cost.cacheWrite }).toEqual({ id, cacheWrite: 0 });
    }
  });
});
