/**
 * Vibe treats some prompt text as instructions to itself. At turn start,
 * Vibe 3.1.5 joins every text block of the ACP prompt with blank lines
 * (`vibe/acp/content.py` `project_prompt`, lines 41-90) and then:
 *
 * - runs a registry command when the first word is `/<command>`, matched
 *   case-insensitively (`vibe/acp/commands/controller.py` `execute`, 70-80);
 * - appends hidden scheduling instructions when the first word is `/loop`
 *   (`vibe/app_server/_loop_prompt.py` `is_loop_prompt`, 57-59);
 * - otherwise appends the full body of every user-invocable skill named by a
 *   leading `/<skill>` or by any later `/<skill>` mention outside code
 *   (`vibe/app_server/_skill_invocation.py` 41-70,
 *   `_unified_harness_backend_adapter.py` `_resolved_invoked_skills`).
 *
 * Pi's text must reach the model literally, so the tether wraps each such
 * token in backticks: Vibe's own rule leaves code alone ("Code is quoted, not
 * addressed to Vibe"). This module mirrors those rules exactly, including
 * Python's notion of whitespace, so the same functions both quote and check
 * the final payload. Tool results Pi returns over MCP during a turn are not
 * part of this text; replayed history is, because it travels as text blocks.
 *
 * Command and skill names come from Vibe's live `available_commands_update`.
 * When no list has arrived, every candidate is treated as live, so the
 * tether quotes too much rather than too little.
 */

/** Characters Python's `str.isspace()` accepts: what `split()`, `strip()` and `\s` use. */
const PY_WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const START_OF_LINE = "(?:(?<![\\s\\S])|(?<=\\n))";
const FENCED_CODE = new RegExp(
  `${START_OF_LINE}[ \\t]*(\`{3,}|~{3,})[\\s\\S]*?(?:${START_OF_LINE}[ \\t]*\\1|(?![\\s\\S]))`,
  "g",
);
const INLINE_CODE = /(`+)[^`\n]*?\1/g;
const SKILL_MENTION = new RegExp(`(?<![^${PY_WS}])/([^${PY_WS}]+)`, "g");
const FIRST_WORD = new RegExp(`^[${PY_WS}]*([^${PY_WS}]+)`);
const MENTION_TRAILING_PUNCTUATION = ".,;:!?)]}'\"`";
const MENTIONED_NAME = /^[a-z0-9][a-z0-9._:-]*$/;
const NON_ASCII = /[^\x00-\x7f]/;

export type VibeInvocationKind = "command" | "loop" | "skill";

export interface VibeInvocation {
  kind: VibeInvocationKind;
  /** Offsets of the token in the joined text, `start` at its slash. */
  start: number;
  end: number;
  /** The name Vibe would act on, as written (for a lone slash, the next word). */
  name: string;
}

/** Live names, lowercased; `undefined` when Vibe has not advertised any yet. */
export type VibeCommandNames = ReadonlySet<string> | undefined;

/** Joined exactly as Vibe joins prompt text blocks. */
export function joinPromptText(texts: readonly string[]): string {
  return texts.join("\n\n");
}

function isLive(name: string, names: VibeCommandNames): boolean {
  // No command or skill name holds a backtick, and nothing casefolds to one.
  // Quoting such a word would re-pair the code spans around it.
  if (name.length === 0 || name.includes("`")) return false;
  // Python's casefold maps a few non-ASCII letters onto ASCII ones; treat any
  // non-ASCII name as live rather than reimplement casefolding.
  return names === undefined || names.has(name.toLowerCase()) || NON_ASCII.test(name);
}

function leadingWord(text: string): { word: string; start: number } | undefined {
  const match = FIRST_WORD.exec(text);
  if (!match) return undefined;
  return { word: match[1]!, start: match.index + match[0].length - match[1]!.length };
}

/** Vibe's exact loop test: the first word, casefolded, is `/loop`. */
function isLoopWord(word: string): boolean {
  return word.toLowerCase() === "/loop";
}

/** Code spans blanked to the same length, so offsets keep their meaning. */
function proseOf(text: string): string {
  const blank = (span: string) => "\u0000".repeat(span.length);
  return text.replace(FENCED_CODE, blank).replace(INLINE_CODE, blank);
}

function mentions(text: string, names: VibeCommandNames): VibeInvocation[] {
  const prose = proseOf(text);
  // Python: command_at = len(prose) - len(prose.lstrip()).
  const lead = leadingWord(prose);
  const commandAt = lead ? lead.start : prose.length;
  const found: VibeInvocation[] = [];
  for (const match of prose.matchAll(SKILL_MENTION)) {
    if (match.index === commandAt) continue;
    let name = match[1]!;
    while (name.length > 0 && MENTION_TRAILING_PUNCTUATION.includes(name[name.length - 1]!)) {
      name = name.slice(0, -1);
    }
    if (!MENTIONED_NAME.test(name) || !isLive(name, names)) continue;
    found.push({ kind: "skill", start: match.index, end: match.index + 1 + name.length, name });
  }
  return found;
}

function leadingToken(text: string, names: VibeCommandNames): VibeInvocation | undefined {
  const lead = leadingWord(text);
  if (!lead || !lead.word.startsWith("/")) return undefined;
  const span = { start: lead.start, end: lead.start + lead.word.length, name: lead.word.slice(1) };
  if (isLoopWord(lead.word)) return { kind: "loop", ...span };
  // A live name is a registry command or a leading skill; both act.
  if (isLive(span.name, names)) return { kind: "command", ...span };
  // A lone slash: Vibe's leading_skill_name drops the slash before splitting
  // (_skill_invocation.py:41-46), so "/ name" still names a skill, across
  // whitespace and block joins. Quoting the slash alone stops it.
  if (lead.word === "/") {
    const next = leadingWord(text.slice(span.end));
    if (next && isLive(next.word, names)) return { kind: "skill", ...span, name: next.word };
  }
  return undefined;
}

/**
 * Every token in `text` that Vibe 3.1.5 would act on, given the live names.
 * This is the exact rule, used for the post-check over the final payload.
 */
export function findVibeInvocations(text: string, names: VibeCommandNames): VibeInvocation[] {
  const lead = leadingToken(text, names);
  // A loop prompt appends loop instructions and resolves no skill.
  if (lead?.kind === "loop") return [lead];
  return [...(lead ? [lead] : []), ...mentions(text, names)];
}

/**
 * Tokens to quote: the leading word when Vibe would act on it, and every live
 * mention, including those behind a leading `/loop`, which become active once
 * the loop word is quoted.
 */
function tokensToQuote(text: string, names: VibeCommandNames): { lead?: VibeInvocation; mentions: VibeInvocation[] } {
  return { lead: leadingToken(text, names), mentions: mentions(text, names) };
}

export interface QuotedPrompt {
  texts: string[];
  quoted: { total: number; leading: number; mentions: number };
  /** What Vibe would still act on in the final text; must be empty to send. */
  remaining: VibeInvocation[];
}

function quoteOnce(texts: string[], tokens: VibeInvocation[]): string[] {
  // Map joined offsets back to blocks; a token never crosses the separator.
  const starts: number[] = [];
  let offset = 0;
  for (const text of texts) {
    starts.push(offset);
    offset += text.length + 2;
  }
  const out = [...texts];
  for (const token of [...tokens].sort((a, b) => b.start - a.start)) {
    let block = starts.length - 1;
    while (block > 0 && starts[block]! > token.start) block -= 1;
    const local = token.start - starts[block]!;
    const length = token.end - token.start;
    const text = out[block]!;
    out[block] = `${text.slice(0, local)}\`${text.slice(local, local + length)}\`${text.slice(local + length)}`;
  }
  return out;
}

/**
 * Wrap each token Vibe would act on in backticks, across the prompt's text
 * blocks as Vibe joins them, then re-run the exact detection on the result.
 *
 * One pass suffices: each added opening backtick pairs with its own closing
 * one, since the name between them holds no backtick, so no other code span
 * is re-paired. The returned `remaining` is the proof, and the send boundary
 * refuses a prompt that still has any.
 */
export function quoteVibeInvocations(texts: readonly string[], names: VibeCommandNames): QuotedPrompt {
  const found = tokensToQuote(joinPromptText(texts), names);
  const tokens = [...(found.lead ? [found.lead] : []), ...found.mentions];
  const out = tokens.length > 0 ? quoteOnce([...texts], tokens) : [...texts];
  return {
    texts: out,
    quoted: { total: tokens.length, leading: found.lead ? 1 : 0, mentions: found.mentions.length },
    remaining: findVibeInvocations(joinPromptText(out), names),
  };
}
