"""Ask installed Vibe 3.1.5 itself what it does with prompt texts.
Usage: vibe-oracle.py gen OUT.json   -> hand + seeded random cases with Vibe's verdicts
       vibe-oracle.py check IN.json  -> for {"texts":[...]} report any text Vibe would act on
Only Vibe's pure text functions are imported; nothing is spawned or sent."""
import json, random, sys
from vibe.app_server._skill_invocation import invoked_skill_names
from vibe.app_server._loop_prompt import is_loop_prompt
from vibe.acp.commands.registry import AcpCommandRegistry
from importlib.metadata import version

COMMANDS = sorted(AcpCommandRegistry().commands)            # registry, as controller.execute uses
SKILLS = ["vibe:create-plugin", "vibe:import", "vibe:skill-creator", "vibe:worktree"]  # advertised in our private home

def vibe_acts(text):
    parts = text.strip().split(None, 1)
    if parts and parts[0].startswith("/") and parts[0][1:].lower() in COMMANDS:
        return {"command": parts[0][1:].lower(), "loop": False, "skills": []}
    loop = is_loop_prompt(text)
    skills = [] if loop else [n for n in invoked_skill_names(text) if n in {s.casefold() for s in SKILLS}]
    return {"command": None, "loop": loop, "skills": skills}

HAND = [
  "Reply with exactly the word OK and nothing else. Context you can ignore: see /vibe:worktree for details.",
  "/loop every morning check the news", "/LOOP", "  /loop", "/loops are fun", "/compact now please",
  "  /HELP  ", "/helpful tip", "hello /compact", "/vibe:worktree", "/VIBE:WORKTREE do it",
  "see /vibe:import.", "see (/vibe:import)", "x/vibe:import", "`/vibe:import`", "```\n/vibe:import\n```",
  "~~~\n/vibe:import\n~~~ and /vibe:worktree", "a /vibe:Worktree b", "a\u00a0/vibe:import", "a\x1c/vibe:import",
  "a\u2028/vibe:import", "a\ufeff/vibe:import", "/vibe:import:", "/vibe:worktree`", "`x /vibe:import",
  "/usr/bin/env and /tmp", "/loop /vibe:worktree", "```py\ncode\n```\n/vibe:import", "/ /vibe:import",
  "text\n\n/vibe:skill-creator", "/vibe:create-plugin/extra", "/vibe:import.)", "``/vibe:import``", "",
  "/ vibe:worktree", "/\nvibe:import", "  /\u2028VIBE:IMPORT now", "/ hello", "/\u00e9``b /vibe:worktree ``",
]
FRAGS = ["/vibe:worktree", "/VIBE:IMPORT", "/vibe:skill-creator", "/compact", "/help", "/loop", "/Loop", "/usr/bin",
         "/tmp", " ", "  ", "\n", "\t", "\u00a0", "\x1c", "\x85", "\u2028", "\ufeff", "`", "``", "```", "~~~", "x",
         ".", ",", ":", ")", "'", "/", "a", "\n```\n", "\n~~~\n", "(", "-", "?", "é", "\u212a", "vibe:import", "VIBE:WORKTREE"]

def gen(out):
    rng = random.Random(20261216)
    cases = [[t] for t in HAND]
    cases += [["first block", "see /vibe:import"], ["/loop", "/vibe:worktree"], ["```", "/vibe:import"], ["a", "```\nb", "/vibe:import"], ["/", "vibe:worktree"]]
    for _ in range(1500):
        blocks = ["".join(rng.choice(FRAGS) for _ in range(rng.randint(1, 10))) for _ in range(rng.choice([1, 1, 1, 2, 3]))]
        cases.append(blocks)
    data = {"vibe": version("mistral-vibe"), "commands": COMMANDS, "skills": SKILLS,
            "cases": [{"blocks": b, "vibe": vibe_acts("\n\n".join(b))} for b in cases]}
    json.dump(data, open(out, "w"), ensure_ascii=False, indent=0)
    print("cases", len(data["cases"]), "acting", sum(1 for c in data["cases"] if c["vibe"]["command"] or c["vibe"]["loop"] or c["vibe"]["skills"]))

def check(inp):
    texts = json.load(open(inp))["texts"]
    bad = [(i, t, vibe_acts(t)) for i, t in enumerate(texts) if (lambda r: r["command"] or r["loop"] or r["skills"])(vibe_acts(t))]
    print(json.dumps({"checked": len(texts), "vibeStillActs": len(bad), "examples": bad[:5]}, ensure_ascii=False))

{"gen": gen, "check": check}[sys.argv[1]](sys.argv[2])
