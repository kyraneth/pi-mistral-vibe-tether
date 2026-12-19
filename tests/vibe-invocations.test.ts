import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findVibeInvocations,
  joinPromptText,
  quoteVibeInvocations,
} from "../src/vibe-invocations.js";

// Verdicts produced by installed Vibe 3.1.5's own text functions
// (tests/fixtures/vibe-oracle.py gen): controller command match, is_loop_prompt
// and invoked_skill_names, over hand-written and seeded random prompts.
const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(join(here, "fixtures/vibe-3.1.5-invocations.json"), "utf8")) as {
  vibe: string;
  commands: string[];
  skills: string[];
  cases: Array<{ blocks: string[]; vibe: { command: string | null; loop: boolean; skills: string[] } }>;
};
const commands = new Set(vectors.commands.map((n) => n.toLowerCase()));
const names = new Set([...commands, ...vectors.skills.map((n) => n.toLowerCase())]);

/** Names the tether would quote in `text`, as written. */
function tetherWords(text: string): string[] {
  return findVibeInvocations(text, names).map((t) => t.name);
}

/**
 * The tether deliberately quotes a little more than Vibe acts on, never less:
 * a name with non-ASCII letters (Python casefolding is not reimplemented) and
 * a command name mentioned mid-text (the live list does not say which names
 * are skills), and a mention behind a leading command or `/loop`, which Vibe
 * ignores only until the leading word is quoted. A backtick pair costs
 * nothing; a miss sends hidden text.
 */
function allowedExtra(word: string, vibe: { command: string | null; loop: boolean }): boolean {
  return /[^\x00-\x7f]/.test(word) || commands.has(word.toLowerCase()) || vibe.command !== null || vibe.loop;
}

describe("Vibe 3.1.5 invocation rules", () => {
  it("finds everything Vibe acts on, and quotes extra only in the allowed cases", () => {
    expect(vectors.vibe).toBe("3.1.5");
    expect(vectors.cases.length).toBeGreaterThan(1000);
    const missed: unknown[] = [];
    const extra: unknown[] = [];
    for (const c of vectors.cases) {
      const text = joinPromptText(c.blocks);
      const words = tetherWords(text);
      const acted = c.vibe.command ? [c.vibe.command] : c.vibe.loop ? ["loop"] : c.vibe.skills;
      const lower = words.map((w) => w.toLowerCase());
      for (const name of acted) if (!lower.includes(name)) missed.push({ text, name, words });
      for (const word of words) {
        if (!acted.includes(word.toLowerCase()) && !allowedExtra(word, c.vibe)) extra.push({ text, word, acted });
      }
    }
    expect(missed).toEqual([]);
    expect(extra).toEqual([]);
  });

  it("quotes every prompt so that nothing is left for Vibe to act on", () => {
    const quoted = vectors.cases.map((c) => quoteVibeInvocations(c.blocks, names));
    expect(quoted.filter((q) => q.remaining.length > 0)).toEqual([]);
    const acting = vectors.cases.filter((c) => c.vibe.command || c.vibe.loop || c.vibe.skills.length > 0);
    for (const c of acting) expect(quoteVibeInvocations(c.blocks, names).quoted.total).toBeGreaterThan(0);
    // For re-checking with Vibe's real functions: vibe-oracle.py check <file>.
    const out = process.env.VIBE_ORACLE_QUOTED_OUT;
    if (out) writeFileSync(out, JSON.stringify({ texts: quoted.map((q) => joinPromptText(q.texts)) }));
  });

  it("leaves prompts with nothing for Vibe untouched", () => {
    for (const c of vectors.cases.filter((c) => !c.vibe.command && !c.vibe.loop && c.vibe.skills.length === 0)) {
      const q = quoteVibeInvocations(c.blocks, names);
      if (q.quoted.total === 0) expect(q.texts).toEqual(c.blocks);
    }
  });

  it("quotes the live reproduction from #48 and a leading /loop", () => {
    const mention = quoteVibeInvocations(
      ["Reply with exactly the word OK and nothing else. Context you can ignore: see /vibe:worktree for details."],
      names,
    );
    expect(mention.texts[0]).toContain("see `/vibe:worktree` for details.");
    expect(mention.quoted).toEqual({ total: 1, leading: 0, mentions: 1 });
    const loop = quoteVibeInvocations(["/loop every morning, then /vibe:import."], names);
    expect(loop.texts[0]).toBe("`/loop` every morning, then `/vibe:import`.");
    expect(loop.quoted).toEqual({ total: 2, leading: 1, mentions: 1 });
    expect(loop.remaining).toEqual([]);
  });

  it("quotes a lone leading slash whose next word names a skill, across whitespace and blocks", () => {
    // Vibe's leading_skill_name drops the slash before splitting, so these
    // invoke the skill; the command controller and is_loop_prompt do not act.
    for (const blocks of [["/ vibe:worktree"], ["/\nvibe:import"], ["/", "vibe:worktree"], ["  /\u2028VIBE:IMPORT now"]]) {
      const q = quoteVibeInvocations(blocks, names);
      expect(joinPromptText(q.texts).trimStart().startsWith("`/`"), JSON.stringify(blocks)).toBe(true);
      expect(q.quoted).toEqual({ total: 1, leading: 1, mentions: 0 });
      expect(q.remaining).toEqual([]);
    }
    // A lone slash before a word that is no live name is left alone.
    expect(quoteVibeInvocations(["/ hello"], names).quoted.total).toBe(0);
  });

  it("never quotes a word holding a backtick, which would re-pair code spans", () => {
    // Inert in Vibe as sent; quoting the leading word would expose the
    // code-quoted mention (Neon's reproductions on PR #49).
    for (const [text, live] of [
      ["/\u00e9``b /vibe:worktree ``", names],
      ["/foo``b /vibe:worktree ``", undefined],
    ] as const) {
      const q = quoteVibeInvocations([text], live);
      expect(q.texts, text).toEqual([text]);
      expect(q.quoted.total).toBe(0);
      expect(q.remaining).toEqual([]);
    }
  });

  it("treats every slash word as live before Vibe advertises its names", () => {
    const q = quoteVibeInvocations(["/anything then /some-skill and /usr/bin"], undefined);
    expect(q.texts[0]).toBe("`/anything` then `/some-skill` and /usr/bin");
  });

  it("quotes next to stray backticks without exposing a protected token", () => {
    // The first is inert in Vibe too: the backtick after the name opens a
    // code span whose blanked mark glues onto the name.
    const cases: Array<[string, number]> = [
      ["a /vibe:import` b /vibe:worktree `", 0],
      ["` a /vibe:import b", 1],
      ["`` a /vibe:import b ` c /vibe:worktree `", 1],
    ];
    for (const [text, total] of cases) {
      const q = quoteVibeInvocations([text], names);
      expect(q.remaining).toEqual([]);
      expect(q.quoted.total).toBe(total);
    }
  });
});
