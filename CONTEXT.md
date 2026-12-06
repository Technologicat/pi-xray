# CONTEXT — pi-xray

Volatile state only: what is in flight, live facts about the machines, where to touch first.
Design lives in `briefs/`, not-now work in `DEFERRED.md`, durable rules in `~/.pi/agent/AGENTS.md`.

## Right now (2026-12-03)

**Milestones 1 and 2 of `briefs/pi-xray.md` are done** — the rename, then the library split into
`lib/session.mjs`, `lib/context.mjs`, `lib/format.mjs`. 33 tests pass; output is byte-identical to the
pre-split tool across every mode.

**Milestone 3 is done** — `bin/pi-salvage`, installed on the personal machine and the AI server; the loose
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

**Milestone 4 is done** — `bin/pi-transcript` (transcript + `--context`), 51 tests, installed on
the personal machine and the AI server, documented in the README and marked in the brief. The cold-reader criterion was
**amended with the user's agreement 2026-12-03**: compression is data-dependent, so the claim is
4–7× on the whole session (self-reporting) and any budget reachable by a declared range — not a
fixed 20 k for a 150 k session. Never dropping a turn is a feature the user endorsed explicitly;
thinking defaults to off.

**Tiered caps landed 2026-12-03 morning** (milestone-4 follow-up, now done). A cap is
`{recent, mid, far}` answered per entry from the round's distance to the end of the branch; the
grammar is `none | full | head:N | recent:N | N`, and **a bare N is the tiered form** — so
`--thinking 400` means 400 chars where the reasoning is live and nothing where it has settled.
Defaults are built through `parseCap`, i.e. the default *is* what you'd type: `results 200`
(recent-only, so settled rounds show `← bash [5 009 chars]` and no stump), `args 240` (tiered,
never 0), `thinking off`, `summaries 1200`, prose `full`. Two exceptions carry their reasons in
comments — args keeps a floor because an operation without arguments is a different fact;
summaries refuse `recent:` because a session holds a handful. 59 tests.

**`/ctx` built 2026-12-03** (`ext/ctx.ts`, 5 tests, 64 total). It reads `ctx.getContextUsage()`
rather than recomputing, shares `statusOf` with the CLI so the bands and advice cannot drift,
and imports nothing from pi's package at runtime (type-only import, erased) — which is both the
safety story inside a live pi and the reason the tests can drive it with a fake `pi`. Verified
that pi's loader accepts the symlink: a deliberately broken extension produces
`Error: Failed to load extension ...` in `-p` mode, and this one produces nothing, auto-discovered
or via `-e`.

**Verified live 2026-12-03:** the user reloaded, ran `/ctx`, and it works. All three machines
carry the symlink. Note also that pi's own status line already shows share of the *window*
(`68.2% / 262k (auto)`) — `/ctx` is the threshold-relative view plus the verdict, and the README
says so; nobody should read the two as duplicates.

**What is left in the milestone:** the work machine only (`git pull` + the three symlinks + remove the loose
`recover-thinking`), and one optional cold-reader round-trip by a second model — the qualitative
clause the mechanical test only approximates. Beyond that, the repo's open questions are in the
brief (the `/ctx` extension being the live one).

**Fleet state as of now:** `the work machine` was unreachable during this milestone (no route to host), so it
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
- **pi 1.8.0 (absorbed 2026-12-04)** added the custom session directory — `--session-dir`,
  `$PI_CODING_AGENT_SESSION_DIR`, the `sessionDir` setting, plus `SessionManager.getCustomSessionDir()`.
  The tools now mirror pi's rule for the new shape: a custom store holds files **flat**, so one store
  can hold several projects and listing it must filter by the `cwd` in each file's header (`--any-cwd`
  asks for the whole store, pi's `listAll`), and a chosen directory equal to the default counts as
  ordinary storage with no filter. `--session-dir` on *our* command line exists because pi's flag is
  process-local and invisible to a second reader. The 1.7.0-era refusal of pi's variable name is kept
  as an **inverted test** with its reason, not deleted.
- The session-directory override **`PI_XRAY_SESSION_DIR`** still means *read exactly this directory,
  no cwd filter*, is still not read by pi, and still outranks the three selectors above — that is what
  a test, a CI job, or an archived tree needs.
- pi dist for imports is **resolved, never hardcoded**: `$PI_PACKAGE_DIR` → `$PI_MANAGED_INSTALL_ROOT`
  → `install/current-version` → newest release directory (**version comparison**, not string sort — a
  string sort ranks 1.9.0 over 1.10.0) → walk up from the `pi` binary. Today that lands on
  `releases/1.8.0/…`. pi's accounting is imported, never reimplemented, so an upgrade that moves these
  files breaks this tool first: **run the tests after every upgrade** — that is how 1.8.0 was absorbed
  (64 green before the session, 71 after).
- Node on the fleet: personal machine 24.16, AI server 26.13, work machine 24.18.
- Session files are read-only here by contract: pi's `loadEntriesFromFile()` appends a newline, which is
  why the reader is hand-rolled and tolerant. Note that `pi-salvage` needs **no pi import at all** —
  reading a session is not the same job as counting tokens — so it starts fast and cannot be broken by
  a pi upgrade that moves the accounting modules.

## Loose ends

- `~/.pi/agent/bin/recover-thinking` is still installed *and* archived in-repo. Retire the loose copy
  when `pi-salvage` is installed; the repo copy is the record from here on.
- The `/ctx` extension idea is filed in `DEFERRED.md`, not built.

## Options raised today, priced, not taken (so they aren't re-derived)

- **Tier the recent window on tokens rather than rounds.** `RECENT_ROUNDS = 5` is anchored to pi's
  `keepRecentTokens = 20 000` — measured median of 5 rounds fit that window when rounds are counted
  as pi counts them — but the spread was 1–11, so a backward token walk would be adaptive and would
  make the far tier rare on short sessions (where "everything is live" is the right answer). ~15
  lines in `tierOf` plus a rework of the tier-boundary tests. Left as a round count: it is anchored,
  with its caveat in the code.
- **A clean test of how badly a model estimates its own context fill.** The naive version is
  contaminated — I tried it and was within 2 points of the truth, but readout numbers had already
  appeared in my context, so that was retrieval as much as feel. Clean protocol: fill a *nested* pi
  session with synthetic text the model has no reason to count, ask it to estimate its fill, then
  read the truth from the session file the nested run left behind. ~20 lines and a few local calls,
  and it would replace an impression with a number in the AGENTS.md fill rule. Not committed to.
