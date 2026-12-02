# CONTEXT — pi-xray

Volatile state only: what is in flight, live facts about the machines, where to touch first.
Design lives in `briefs/`, not-now work in `DEFERRED.md`, durable rules in `~/.pi/agent/AGENTS.md`.

## Right now (2026-12-03)

**Milestones 1 and 2 of `briefs/pi-xray.md` are done** — the rename, then the library split into
`lib/session.mjs`, `lib/context.mjs`, `lib/format.mjs`. 33 tests pass; output is byte-identical to the
pre-split tool across every mode.

**Milestone 3 is done** — `bin/pi-salvage`, installed on maia and pleione; the loose
`~/.pi/agent/bin/recover-thinking` is retired on both (archived in-repo). Acceptance gate met: dumps
byte-identical to the archived Python on the 33-killed-turn poseman session (8 ids, 65 B to 66 KB),
and in list mode every legacy line is a literal prefix of ours. 41 tests, 0 skipped.

- `tools/legacy/recover-thinking.py`, the Python original, archived byte-for-byte (md5 `d9ba5756…`).
  Pristine on purpose: it is the golden reference the byte-identity gate runs against, so a note inside
  it would break the thing it documents. Its provenance goes beside it.
- `pickSessionPath()` in `lib/session.mjs` — the "which session is current" rule, extracted from
  `pi-ctx`'s `main()` when the second consumer appeared. Two implementations of that rule is the
  disagreement this repo exists to prevent.
- `bin/` created; `pi-ctx.mjs` moved to `bin/pi-ctx.mjs`; symlinks retargeted on all three machines.

**Milestone 4 is implemented and tested, not yet documented or installed** — `bin/pi-transcript`,
51 tests green. Two modes: transcript (default) and `--context` (pi's own projection), a budget
ladder, and range scoping (`--turns N`, `--since WHEN`).

*Agreement half of the exit test: met.* On a 26 MB session `--context` reports `used 217 119
tokens [provider usage of the last round] · anchor round 3d20c17e` — identical to `pi-ctx
--json`'s `tokens` and `usage_round_id`, and pinned by a test.

*Cold-reader half: the criterion needs amending, and the numbers are the argument.* The brief
says a ~150k-token session should render under 20k **as a whole**. Measured on nine sessions of
106k–173k context: three fit 20k fully degraded; the rest land at 24k–40k. The breakdown of the
worst (37k render of a 173k session) says why: 60% of what is left is prompt and reply prose
(174 prompts, ~500 reply blocks, already under their truncation caps), 36% is 520 tool-call
lines. Reaching 20k would need deleting turns or cutting every block to a line — i.e. the 20k
figure was a guess at "small enough", not a property of the corpus.

So the tool fits a **range** as well as a budget, and that is what the workflow actually wants:
the same 173k session at `--turns 80` renders at 19 971 and fits, with every prompt, reply and
call of that range present. Proposed amended criterion: **whole session → 4–7× smaller, always
saying what it did; any budget → reachable by a named range the document declares.** Needs a yes
from the user; the code already implements it either way.

**Remaining for milestone 4:** README section; mark milestone 4 in `briefs/pi-xray.md` with the
numbers above; install symlink on maia + pleione (and electra when it's back); optionally one
cold-reader round-trip check by a second model (the qualitative clause the mechanical test can
only approximate).

**Fleet state as of now:** `electra` was unreachable during this milestone (no route to host), so it
still has the *old* layout: a dangling `~/.pi/agent/bin/pi-ctx` symlink pointing at the pre-`bin/`
path, no `pi-salvage`, and the retired loose `recover-thinking`. The fix, next time it's up:
`cd ~/Documents/koodit/pi-xray && git pull && ln -sfn ~/Documents/koodit/pi-xray/bin/pi-ctx.mjs
~/.pi/agent/bin/pi-ctx && ln -sfn ~/Documents/koodit/pi-xray/bin/pi-salvage.mjs
~/.pi/agent/bin/pi-salvage && rm -f ~/.pi/agent/bin/recover-thinking`, plus the hand-synced
`~/.pi/agent/AGENTS.md` (it names the old tool).

## Live facts

- Paths: repo `~/Documents/koodit/pi-xray`; installed `~/.pi/agent/bin/pi-ctx` → `bin/pi-ctx.mjs`
  (symlink, per machine, not in git — a fresh box needs `fleet-pull pi-xray` plus that one line). Entry
  points keep `.mjs`: without a `package.json` `type`, Node reads an extensionless file as CommonJS and
  the top-level `import` is a syntax error at exec time. The typed name comes from the symlink.
- The session-directory override is **`PI_XRAY_SESSION_DIR`**, honored by every tool in this repo and
  **not a pi variable** — `lib/session.mjs` records why the name refuses both pi's shape and a single
  CLI's.
- pi dist used for imports:
  `~/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist` — pi's own
  accounting is imported, never reimplemented. A pi upgrade that moves these files is the thing that
  breaks this tool first; run the tests after an upgrade.
- Node on the fleet: maia 24.16, pleione 26.13, electra 24.18.
- Session files are read-only here by contract: pi's `loadEntriesFromFile()` appends a newline, which is
  why the reader is hand-rolled and tolerant. Note that `pi-salvage` needs **no pi import at all** —
  reading a session is not the same job as counting tokens — so it starts fast and cannot be broken by
  a pi upgrade that moves the accounting modules.

## Loose ends

- `~/.pi/agent/bin/recover-thinking` is still installed *and* archived in-repo. Retire the loose copy
  when `pi-salvage` is installed; the repo copy is the record from here on.
- The `/ctx` extension idea is filed in `DEFERRED.md`, not built.
