# pi-xray milestone — one repo for pi session forensics

**Status:** design settled 2026-12-01 (decided in the session that built `pi-ctx`); build
2026-12-02. **Milestones 1–4 done 2026-12-02/03** — the repo now holds `pi-ctx`, `pi-salvage` and
`pi-transcript` over one `lib/`. Tool names reflect the decision of 2026-12-02 (`pi-salvage`,
not `pi-thoughtreader`).

## The decision

`pi-ctx` becomes **`pi-xray`**: one repo holding the small CLI tools that read pi session
JSONL. Three tools in scope, one shared core.

Renaming is cheap now and only now — the repo is a day old, the clone URL still redirects
forever-in-practice (until something else claims `pi-ctx`), and the only consumers are the
three machines in this fleet.

**Why one repo, and why that reason is not "small repos are annoying":** all three tools need
the same three sharp-edged primitives, and getting any of them wrong is silent:

1. locate the session file (cwd → `--home-user-x--` encoding; header-`cwd` check before
   trusting a newest-by-mtime file);
2. read it **read-only and tolerantly** — pi's own `loadEntriesFromFile()` repairs a missing
   trailing newline with `appendFileSync`, which splices a live session's in-progress record
   in half;
3. infer the branch (`leaf =` last entry in file order, which is how `SessionManager._buildIndex`
   infers it on resume).

Two implementations of "which session is current" is an arbitrary pair: the readout and the
transcript tool disagreeing, or one of them clobbering a live file. One repo is forced by that
coupling. Taste agrees, as a second and weaker vote.

## Structure

```
pi-xray/
  lib/session.mjs     discovery, tolerant read, branch/tip walk, pi-dist locate + import
  lib/context.mjs     the token accounting currently in pi-ctx.mjs (imports pi's own functions)
  bin/pi-ctx.mjs      readout (existing tool, unrenamed — `pi-ctx` is what people type)
  bin/pi-salvage              recover-thinking, ported (§ port)
  bin/pi-transcript      history / context extractor (§ extractor)
  test.mjs            one suite at the root, where `node --test` finds it without config
  tools/legacy/       the Python original of pi-salvage, kept pristine as the golden reference
  DEFERRED.md         open items travel with this code
  README.md           tool table, one section per tool
```

Entry points keep the `.mjs` extension: without a `package.json` carrying `"type":
"module"`, Node reads an extensionless file as CommonJS and the top-level `import` is a
syntax error at exec time. The name a human types comes from the *symlink*
(`~/.pi/agent/bin/pi-ctx` → `bin/pi-ctx.mjs`), so the extension is invisible in use.

`bin/` here means "entry points", not a PATH directory: the install is a symlink per tool into
`~/.pi/agent/bin`, which pi itself prepends to `PATH` for every shell it spawns
(`utils/shell.js` → `getShellEnv`), so nothing needs a `PATH` edit for agent use. An install
script symlinks all three at once — today's one-line `ln -s` becomes three, which is the point
where a human forgets.

## `pi-transcript` — the extractor

**Motivation (the user's, verbatim in spirit):** salvage *chats* — session logs with tool
output stripped completely or mostly, small enough to hand to a model in Open WebUI and discuss
what happened in the terminal. Proven workflow: Claude Code logs → claude.ai, via
`cc-log-extract.py` (`substrate-independent/scripts/`, 492 lines + pytest).

Language: **JS**, and not by default. `cc-log-extract`'s own logic is CC-specific
(`message.model` string shapes, CC-turn tagging), so Python buys ~zero reuse with the sibling;
and JS buys the second mode below for free. `cc-log-extract` is a shape-of-capabilities
reference, not a thing to port.

Two modes:

- **`--transcript`** — the whole history, tree and all: user/assistant turns, thinking included
  or not (`--thinking`), tool calls summarised to one line or dropped (`--tools none|summary|full`),
  model and reasoning level per turn, compaction boundaries marked. The cold-reader path.
- **`--context`** — what pi would actually send *right now*: compaction-truncated,
  branch-correct, via pi's own `buildSessionProjection`. Not reachable from Python without
  re-implementing pi's projection, i.e. guessing. This is `pi-ctx`'s token question answered in
  text, and the two tools share `lib/context.mjs` to say the same thing about the same session.

From `cc-log-extract`, worth carrying over: multi-session input, `-o` output, per-turn model
tagging, and the discipline of keeping the raw model identifier verbatim somewhere (grouping is
a convenience; the raw string is the record).

**The cold-reader test** — the acceptance test for transcript mode, since it is the point of the
tool: a real session of
~150 k tokens renders under a stated budget (say 20 k) while keeping every user prompt, every
assistant text block, and the tool-call *names and arguments* — and the render round-trips: it
contains enough that a cold reader can say what the session decided. A byte-count reduction with
no such check is a metric, not a capability.

## `pi-salvage` — recover-thinking, ported

Today: `~/.pi/agent/bin/recover-thinking`, Python, ~150 lines, and **unversioned** —
`~/Documents/koodit` is not a repo, so the only copies are two on the personal machine (identical md5) and one
hand-placed on the AI server. The work-machine box unchecked (offline tonight). Documented in the global
`~/.pi/agent/AGENTS.md` ("Recovering truncated thinking"), which means the other boxes are told
to use a tool they may not have and nobody can diff. Hence: git it.

Gains from the port:

- **branch awareness** — it currently lists killed turns in file order across all branches;
  with `lib/session.mjs` it can say which are on the live branch and which are abandoned.
- the tolerant reader and header-`cwd` session discovery that `pi-ctx` already has (its
  `newest_session()` sorts by mtime without checking the header `cwd`, so a stray `.jsonl` in
  the directory is a candidate).
- the test suite, where today the only test is me using it.

Semantics to preserve exactly: killed = assistant message with `stopReason` `"length"`,
`"aborted"`, or `"error"`; thinking lives under the block's **`thinking`** key, not `text`
(probing `text` reads it as empty, which is how it hides); list mode + dump mode by exact-or-unique-prefix id;
exit 1 when there is nothing to dump. The AGENTS.md salvage protocol ("dump first, analyze
second") is the documented use and should be the README's first example.

## Milestones, each independently committable

1. Rename `pi-ctx` → `pi-xray` on GitHub; `git mv` locally; update the fleet table
   (`~/.claude/scripts/fleet-pull.sh`), the *Harness* entry in `~/.claude/CLAUDE.md`, the
   symlink note in `~/.pi/agent/AGENTS.md`, and the README's clone/symlink lines. Push, then
   `fleet-pull` on the other boxes and re-point their symlinks. **Exit:** `pi-ctx` gives an
   identical readout on all three machines from the new path; `node --test` green on all three.
2. **Done 2026-12-02.** Extracted `lib/session.mjs` + `lib/context.mjs` + `lib/format.mjs`;
   `pi-ctx.mjs` is the CLI (parse, render, exit). **Exit:** 28 tests still pass (now 33), and
   `lib/session.mjs` is asserted against pi's `getDefaultSessionDir` over the cwds that humans
   actually type — see the findings below, two of which that test is what caught.
   - Output is byte-identical to the pre-split tool on the same session file, across the
     default, `--json`, `--branches --json`, `--history` and `--all` paths. That check is the
     one worth repeating by hand after any future reshuffle: `node /tmp/old.mjs --session F`
     versus the new one, `diff` clean.
   - **A third module appeared.** The brief said two; `statusOf` (accounting) needs
     `durationSince` (display), and importing a formatter from the CLI would have pointed an
     arrow the wrong way. So `lib/format.mjs` is a leaf, and a test asserts it stays one.
   - **`buildSessionPath` is not an export of pi 1.7.0** (`core/session-manager.js` exports
     `getDefaultSessionDir` and the projection/context builders). Recorded so the next reader
     does not go hunting for it; the pinning target is `getDefaultSessionDir`.
   - **Two defects the new tests caught, both pre-existing:**
     1. The reader honored `PI_CODING_AGENT_SESSION_DIR` — **a variable pi does not define**
        (no such string anywhere in pi 1.7.0's `dist/`). Setting it would have pi write to the
        encoded path while the readout looked elsewhere, and the symptom is indistinguishable
        from "this directory has no sessions". Renamed to `PI_CTX_SESSION_DIR`, with a test
        asserting both halves: ours wins for us, and pi is unaffected.
        - *Later the same day, renamed again to `PI_XRAY_SESSION_DIR`.* The first rename fixed a
          false claim about **pi**; the second fixed a false claim about **reach** — `pi-salvage`
          honors the same variable, so a name carrying one CLI's name misdescribed the library.
          Two renames in two days is the smell to look for; the cause is that the scope genuinely
          changed between them, not that the first naming was careless. No users to break, and no
          compatibility shim: a day-old knob in a public repo is cheaper to rename than to alias.
     2. `cwd` was encoded raw. pi resolves it first, so `/home/u/proj/` (trailing separator,
        or `~`, or `file://`, or a relative path) encoded to a directory that does not exist.
        Same silent "empty" symptom. Now mirrored through a `resolveLikePi` and pinned over
        all five forms.
3. Port `recover-thinking` → `bin/pi-salvage`; delete the loose `koodit/recover-thinking`
   once the symlink points into the repo; sweep docs for the old name (`grep -rn
   recover-thinking ~/.pi ~/.claude ~/Documents`). **Exit:** on a real session with a killed
   turn, byte-identical dump to the Python version, plus a branch column the Python version
   cannot produce.
4. **Done 2026-12-03.** `bin/pi-transcript` — transcript + `--context`, the budget ladder, range
   scoping (`--turns`, `--since`), 51 tests. `--context` agrees with `pi-ctx` on tokens *and*
   `usage_round_id` (measured `217 119` / `3d20c17e` on a 26 MB session), pinned by a test.
   - **The cold-reader criterion, amended with the user's agreement 2026-12-03.** The fixed
     "~150 k renders under 20 k whole" was a guess at *small enough*, not a property of the corpus:
     compression is bounded by what the session says (Shannon), and of nine real sessions at
     106 k–173 k context, three fit 20 k fully degraded while the rest land at 24 k–40 k — the
     worst being 60% prompt-and-reply prose with ~500 reply blocks already under their caps.
     **Now: whole session → 4–7× smaller, always self-reporting what it did; any budget → reachable
     by a declared range.** The same 173 k session at `--turns 80` renders at 19 971 and fits.
   - **Never dropping a turn is a feature, agreed explicitly.** The floor is the recent exchange
     (last 5 prompts, last 3 replies) kept whole; below that the document reports `OVER` and names
     the range options rather than producing something that looks like the session.
   - Biggest measured lever: argument **payload** keys (`content|newText|oldText|text|data|body|patch`)
     collapse to `<N chars>` — 156 k → 97 k tokens on the 26 MB session, every path kept.
   - `--thinking` defaults to **off**: the out-loud content is the gist. A killed round prints a
     `⚠` line pointing at `pi-salvage` so the pointer survives the absence.
5. **Done 2026-12-03: tiered caps**, filed the night it was asked for and built the next morning.
   The prose-only age tiers became a property of every truncation dimension: a **cap** is
   `{recent, mid, far}`, the tier is the distance of a *round* from the end of the branch, and a
   bare number means the tiered form (`head:N` stays flat). Two commits on purpose — the mechanism
   with defaults unchanged (58 green), then the defaults flipped to *what you'd type* (59 green).
   Behaviour changes worth naming: the recent tier is five **rounds** whole rather than five
   prompts plus three reply blocks — two rulers over one exchange, which is how half a pair could
   get cut — so the ladder's floor rose by about two replies; and the default `results 200` is now
   recent-only, so a settled round keeps `← bash [5 009 chars]` and no stump. `args` never reaches
   0 in any tier, and `summaries` is not tierable; both carry their reasons in the code.

## Open questions

- ~~Final name for `recover-thinking`~~ **Decided 2026-12-02: `pi-salvage`.** Shorter than the
  alternatives, and accurate to the case that matters — output cut off mid-thinking, work salvaged
  off disk. Alternates kept for the record: `pi-thoughtreader` (the assistant's pick; pairs with
  `pi-xray` — one sees inside, the other reads the mind back), `pi-ghosts` (exact but gothic),
  `pi-residue` (clinical), `pi-memento`.
  - The assistant's objection to `pi-salvage` was that "salvage" is the *extractor's* motivation.
    It isn't: the extractor is `pi-transcript`, which never says the word — the collision lived
    only in this brief's prose, in the phrase "the salvage test" for the extractor's acceptance
    test. That phrase is now **the cold-reader test**, which is what the test actually is, so the
    word has one owner.
- ~~Does the `/ctx` pi extension live in this repo too?~~ **Built 2026-12-03, in this repo**
  (`ext/ctx.ts`), by the coupling argument it predicted: it shares `statusOf` and
  `COMPACTION_DEFAULTS` with `lib/context.mjs`, so CLI and command cannot drift apart. Two properties
  worth keeping in mind when it changes:
  - **It imports nothing from pi at runtime.** Its pi import is `import type`, erased at load, so a pi
    upgrade that moves the accounting modules cannot break the readout — the same argument that keeps
    `pi-salvage` off pi's modules entirely.
  - **It reports through `ctx.ui.notify()`, which is TUI-only and never written to the session file.**
    A `/ctx` reading therefore leaves no forensic trace, and cannot be cited later. That is a deliberate
    trade (a session entry per readout would be log pollution for a number re-derivable from each
    entry's own `usage`), but it has a consequence: the citable readout is `pi-ctx`, and a claim about
    what `/ctx` once printed is unverifiable by construction. Learned the hard way on 2026-12-04, when
    a context figure asserted from memory turned out to have never been measured at all.
- Electra: check `~/.pi/agent/bin/recover-thinking` exists when the laptop is back.
