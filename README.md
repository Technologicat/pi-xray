# pi-xray — session forensics for [pi](https://pi.dev)

One repo for the small command-line tools that read pi's session files. They share session
discovery, a read-only tolerant reader and branch inference, which is why they live together:
two implementations of "which session is the current one" is an arbitrary pair that fails
silently.

- **`pi-ctx`** — built. The context-usage readout, documented below.
- **`pi-salvage`** — built. Dump the thinking (and text) of turns pi killed mid-output.
  Ported from a Python original kept in `tools/legacy/`, and byte-identical to it on the dump.
- **`pi-transcript`** — built. Render a session as a chat (transcript), or as the context pack pi
  would send right now (`--context`).
- **`/ctx`** — built. The readout as a pi command, from inside the process that knows what a
  round in flight costs (`ext/ctx.ts`).

Repo and CLI names are deliberately different: the repo is `pi-xray`, the commands stay literal
about what they do, so what lands on `PATH` is `pi-ctx`, `pi-salvage` and `pi-transcript`.

For my stance on AI contributions, see the [collaboration guidelines](https://github.com/Technologicat/substrate-independent/blob/main/collaboration.md).

---

## `pi-ctx` — context-usage readout

Answers the question pi's footer only half asks: **how full is my context, how
fast is it filling, what is filling it, and how many rounds until pi compacts?**

pi computes this number every round (it is the test for auto-compaction) but
never shows it as tokens, and nothing in the `PI_*` environment carries tokens at
all — provider, model, session id/file, reasoning level, and that is the list.
The session JSONL *does* record per-round provider usage, so the readout is
reconstructible from disk. It is also reconstructible **exactly**, because pi's
own functions are importable.

```
$ pi-ctx
gufo/flash-next  thinking=medium  session 01a231ee…
  window 262 144   reserve 16 384   threshold 245 760
  █████████░░░░░░░░░░░░░░░░░░░░░  28.7% of window   30.6% of threshold
  used 75 109 tokens  [provider usage of the last round]
  headroom 170 651 tokens to the threshold  ≈ 258 rounds at 660/round (median of 10)
  shape (chars/4 est.): tool results 36%  system 23%  assistant thinking 16%  tool calls 24%
  rounds 27  · compactions 0  · last round 16s ago
  OK
  compaction fires when used > 245 760 (keepRecent 20 000)
  per-round output cap 16 384 tokens — thinking is charged against it
  pi 1.8.0 · as of 14:27:18 UTC
```

## Install

Node ≥ 22.19 — the floor is pi's own `engines.node`, not a guess beside it. No dependencies: `bin/`
holds the entry points, `lib/` the code they share.

```sh
git clone git@github.com:Technologicat/pi-xray.git ~/Documents/koodit/pi-xray
ln -s ~/Documents/koodit/pi-xray/bin/pi-ctx.mjs       ~/.pi/agent/bin/pi-ctx
ln -s ~/Documents/koodit/pi-xray/bin/pi-salvage.mjs   ~/.pi/agent/bin/pi-salvage
ln -s ~/Documents/koodit/pi-xray/bin/pi-transcript.mjs ~/.pi/agent/bin/pi-transcript
ln -s ~/Documents/koodit/pi-xray/ext/ctx.ts          ~/.pi/agent/extensions/ctx.ts
```

The last one is optional and does something slightly different: it installs the `/ctx`
command *inside* pi rather than a shell tool beside it.

One symlink per tool: `bin/` holds the entry points, `lib/` the shared reader and
accounting. The installed name comes from the symlink, so the `.mjs` (which Node needs,
to read the file as ESM rather than CommonJS) is never typed.

**Windows.** No symlink step. Each tool ships a `.cmd` launcher beside its `.mjs`, and the repo's
`bin\` goes on `PATH`:

```powershell
git clone git@github.com:Technologicat/pi-xray.git $HOME\Documents\koodit\pi-xray
$HOME\Documents\koodit\pi-xray\bin\install-windows.ps1        # writes launchers to ~\.pi\agent\bin
```

The installer **generates** each `.cmd` with the absolute path to its `.mjs` baked in, rather than
shipping a static shim that locates the code from its own directory. That choice is forced, not
stylistic: `%~dp0` is only reliable when the batch file was invoked with a path, and under a bare PATH
lookup it expands against the *caller's* cwd — reproduced on a Windows runner, where a static shim
looked for `pi-ctx.mjs` in whatever directory the user was standing in. The cost is one re-run after
moving the checkout, which is the same obligation an npm global install already carries.

This replaced an earlier design that shipped a static `.cmd` beside the `.mjs` and located the code with
`%~dp0`. That mechanism does not exist to be trusted: when `cmd.exe` reaches a batch file through a bare
PATH lookup, `%0` carries the name *as typed*, so `%~dp0` expands against the caller's current directory
and the launcher goes looking for `pi-ctx.mjs` beside whatever directory the user was standing in. It was
reproduced on a Windows runner — which is why nothing about the shipped launcher depends on it now.. the
session-directory logic is not yet passing there (see *Portability*).

**Update, same day: supported.** All 72 tests pass on `windows-latest` across Node 22, 24 and 26. Nine
Linux-invisible defects stood between the two states — module specifiers, `split("/")`, two literal POSIX
paths, a `file://` cwd that had to refuse where pi refuses, the `cmd` quoting chain, a shim that could
not locate its own code, and an assertion that assumed the host was case-sensitive. "We tested on
Windows" is only worth what the CI matrix says it is.

Inside pi this needs no `PATH` edit: pi prepends its agent `bin/` directory to
`PATH` for every shell command it runs (`utils/shell.js`, `getShellEnv`), so all
three are available to the agent immediately — and they pick up
`$PI_SESSION_FILE`, which names the session you are typing in.

In a plain shell outside pi that directory is usually not on `PATH`, so either
call it by path or add a symlink in a directory that is:

```sh
ln -s ~/Documents/koodit/pi-xray/bin/pi-ctx.mjs ~/.local/bin/pi-ctx
```

The tool reads, and never writes; see [Tests](#tests) for why that is a contract
rather than a preference.

Works with pi 1.7.x and 1.8.x. It imports pi's accounting functions by path rather than
reimplementing them, so a pi that moves those files shows up as a loud failure
naming the paths it tried — never as a plausible-looking wrong number.

## Usage

| | |
|---|---|
| `pi-ctx` | live session of the current directory (`$PI_SESSION_FILE`, else newest) |
| `pi-ctx --session FILE` | a particular `.jsonl` |
| `pi-ctx --last` | newest session of cwd, ignoring `$PI_SESSION_FILE` |
| `pi-ctx --all` | one row per session of this directory |
| `pi-ctx --branches` | one row per leaf tip of the session tree |
| `pi-ctx --history [N]` | per-round timeline: tokens, delta, stop reason, level (default 15) |
| `pi-ctx --json` | machine-readable (one object; `--all` emits NDJSON; `--branches`/`--history` add `branches`/`timeline` arrays) |
| `--cwd DIR` | read another directory's sessions (outranks `$PI_SESSION_FILE`) |
| `--session-dir DIR` | a custom session store (pi 1.8.0) — see *Where sessions live* |
| `--any-cwd` | in a custom store, every project's files rather than only this cwd's |
| `--agent-dir DIR` | pi config dir (default `$PI_CODING_AGENT_DIR`, `~/.pi/agent`) |
| `--leaf ID` | read the branch ending at entry `ID` |
| `--width N`, `--no-color` | bar width; plain output |

`pi-ctx --history 5` is the timeline view — the per-round deltas that explain a
sudden jump, and the row that killed a session:

```
     # time        tokens    delta  stop      think  note
   680 14:26:23   242 364   +2 467  toolUse   high    3ccae087
   681 14:27:15   245 920   +3 556  toolUse   high    1d9e1aeb
   682 14:37:08   246 439     +519  toolUse   high    37ca0433
   683 14:49:26         0        -  aborted   high   zero usage  bf59ff8b
```

Exit codes: **0** readout produced, **1** nothing to read (no session file, no
usage on the branch), **2** usage error (bad flag, missing file, pi not found).

A real `--all`, over the sessions of a long-running project (paths and session
ids anonymised, numbers as printed) — the view that tells you which session to
revive and which to abandon:

```
sessions of ~/projects/a-long-one
  session              model                       used   %thr  rounds cmpt  status
  01a22b02…            gufo/flash-next          217 560    89%     717    5  OK  2m ago
  01a21d8e…            gufo/flash-next          201 320    82%     429    3  OK  1.9d ago
  01a2182d…            gufo/flash-next          246 926   100%     678    4  OVER THRESHOLD  4.0d ago
  01a187a6…            gufo/flash-next          217 119    88%    1840   19  OK  5.0d ago
  01a1427d…            lmstudio/qwen            147 103      ?     370    7  UNKNOWN  34.6d ago
```

The `UNKNOWN` rows are sessions that name a model since dropped from
`models.json` — no window, so no percentage, and the tool says so instead of
guessing. The `OVER THRESHOLD` one had gone quiet for four days with no
compaction entry after it, which is the wedge the next section is about.

## Layout

Each `bin/` file is a CLI: argument parsing, its renderers, and the only place in its own tool
that exits the process. The parts worth importing live beside them.

| module | holds | never holds |
|---|---|---|
| `lib/session.mjs` | finding pi, the session-directory encoding, the tolerant JSONL reader, the tree walk | rendering; `process.exit` (it throws an `Error` with `exitCode` instead) |
| `lib/context.mjs` | the token accounting, imported from pi; the compaction threshold; model metadata; `statusOf` | the CLI; any guess at a number pi already computes |
| `lib/format.mjs` | number groups, bars, relative time | any knowledge of sessions (it is a leaf) |
| `bin/pi-salvage.mjs` | the killed-turn listing and dump, plus the branch column | an import of pi — it needs none |
| `bin/pi-transcript.mjs` | the chat render, the budget ladder, and `--context` via pi's own projection | a second discovery rule, reader, or tree walk |
| `ext/ctx.ts` | the `/ctx` command: live usage inside pi, sharing `statusOf` and the formatting | a runtime import of pi's package — its pi import is `import type`, erased |

The arrows go one way — **no library imports the CLI** — and a test pins that, in the
same way it pins the encoding: the reason for the split is that `pi-salvage` and
`pi-transcript` import the reader and the accounting without acquiring a color table
and an argument parser. A library that reaches back "for just one helper" turns three
tools back into three copies of the same code.

`pi-salvage` is the proof the split pays: it imports `session` and `format` and stops there.
No pi import at all, so a pi upgrade that moves the accounting modules cannot break recovery,
and it starts without touching the 20 MB of pi's code the readout loads.

`pi-transcript` shows where the line sits rather than arguing for it: it imports `session`,
`context` and `format`, and reaches into pi exactly once — `buildSessionProjection`, in
`--context` — because there the whole point is to send what pi would send. Transcript mode works
from the file alone, so an archived session renders with no pi installed.

Tests import through `bin/pi-ctx.mjs`'s re-exports (the public surface), so moving a function
between modules is a refactor rather than a breaking change; the library surface itself is
asserted separately, because the surface is what the next tool will link against.

## Why the number is pi's number

A readout that disagrees with the harness is a readout you learn to ignore, so
`pi-ctx` imports pi's own accounting instead of reimplementing it
(`dist/core/compaction/compaction.js`, `dist/core/session-manager.js`):

```
contextTokens =
  hasContextEdits                   ? estimateProjectedContextTokens(projection, branch)
  : last usage invalid or all-zero  ? estimateContextTokens(messages)
  :                                   calculateContextTokens(lastUsage)
```

That cascade is `agent-session.js`'s, case for case, and
`calculateContextTokens(usage)` is `usage.totalTokens ||` the sum of its
components — the provider-reported size of that round's **whole request**, which
is the context. Prompt caching is invisible to it by design: cached or not, those
tokens are in the window.

The threshold is the same test pi runs: `used > contextWindow − reserveTokens`,
with `reserveTokens` read from `settings.json` including its per-model
`compaction.modelOverrides`. The installed pi's version is printed on every
readout, because pi's internals are not a stable API and a silently-drifted
number is this tool's one catastrophic failure mode.

Three consequences of reading a file rather than living memory, all deliberate:

- **The reading is as of the last completed round.** Anything appended since
  (an in-flight tool result) is added as pi's chars/4 estimate and shown
  separately as `+N est.`, so the anchor stays pi's figure.
- **Aborted and error rounds carry no accounting.** Their `usage` is all-zero and
  pi skips them; the last *valid* usage stands. But their partial content *was*
  persisted and *is* replayed, so it counts as trailing tokens. (Both halves of
  that are pinned by tests — they are exactly the two readings of "aborted + zero
  usage" that are easy to get backwards.)
- **Session selection**: the bare invocation reads `$PI_SESSION_FILE` (the
  session you are typing in); `--cwd`, `--last`, `--all`, `--session-dir` and
  `--any-cwd` mean "that directory's sessions" and deliberately outrank the env var.
- **Where sessions live** (pi 1.8.0). Default: `~/.pi/agent/sessions/<encoded cwd>/`. But
  `--session-dir`, `$PI_CODING_AGENT_SESSION_DIR` and the `sessionDir` setting move them — and
  in that case they land **flat** in the chosen directory, so one store can hold several
  projects and the directory name no longer says which. These tools mirror pi's rule for that
  shape: read the `cwd` out of each file's header and offer only the matches (`--any-cwd` for
  the whole store, pi's own `listAll`), and treat a chosen directory equal to the default as
  ordinary storage, where no filter applies. Our own `--session-dir` is needed only when
  someone launches `pi --session-dir X` without also setting the env var or the setting — pi's
  flag is process-local and invisible from outside, which is a limit of the second reader, not
  a missing feature.
- **`$PI_XRAY_SESSION_DIR`** overrides the session directory outright, for every tool in this repo
  (it lives in the shared reader, not in one CLI), and outranks all three selectors above. It is not a
  redundant spelling of them: pi's selectors choose a store and then narrow it to one project, ours
  says to read a directory as it is. The table and the history of a decision that reversed are in
  **Which session directory?** below.

- **`cwd` is normalized before it is encoded**, the way pi normalizes it: tilde
  expansion, `file://`, relative-to-`$PWD`, trailing separators. Skipping this does
  not crash — it encodes a directory that does not exist and reports a session full
  of rounds as empty. A test compares the encoding with pi's own function over all
  of those forms.

### Which session directory? Two selectors, and what each one means

pi 1.8.0 made "where are the sessions?" a question with more than one answer, so the overrides in play
are worth stating side by side. They are not the same knob twice: pi's choose a *store* and then narrow
it to the project you are in; ours says to read a directory as it is, and to stop narrowing.

| selector | who honors it | what it means | cwd filter? |
|---|---|---|---|
| `--session-dir DIR` | pi, in its own process / these tools, via **our** flag | store and read sessions in `DIR` | **yes** — a custom store mixes projects, so only files whose header `cwd` matches |
| `PI_CODING_AGENT_SESSION_DIR` | **pi and** these tools | the same, set once for an environment | **yes** |
| `sessionDir` in `settings.json` | **pi and** these tools | the same; a relative path resolves from the session cwd | **yes** |
| *nothing set* | — | `~/.pi/agent/sessions/<encoded cwd>/` | no — the directory already *is* the project |
| **`PI_XRAY_SESSION_DIR`** | **these tools only; pi ignores it entirely** | **read exactly this directory**: no cwd encoding, no filtering, and it outranks every row above | **no** |

The filter in the first three rows is not a policy made here — it is what pi itself does
(`SessionManager.list` → `sessionCwdMatches`), because a flat store has no per-project directory to
stand in for the question. A file whose header carries no `cwd` matches nothing: pi's rule, and also
the conservative one, since an unattributable session should not be silently offered as yours.

The last row exists because the people who need it are reading a store that is **not** the current
project's: a test fixture, a CI job pointed at a captured tree, an archived `sessions/` copied from
another machine where the header `cwd` names a path that does not exist here. Filtering that by "my"
cwd answers *nothing*, which is exactly backwards for the reason it was pointed there. `--any-cwd` is
the per-invocation form of the same intent — pi's precedence, without its filter.

Two consequences. Set `PI_XRAY_SESSION_DIR` and every tool here reads that one directory and only that
one, while pi keeps writing wherever pi likes: that is the point when you are reading a copy. And
because pi does not read it, setting it permanently for CI or a container changes nothing about pi's
behavior — it is an instruction to the reader, not to the writer.

**The history, because it reversed.** Under pi 1.7.0 this repo *refused* to honor
`PI_CODING_AGENT_SESSION_DIR`: the string appeared nowhere in pi's dist, so an override named as though
pi shared it would have pi writing to one place while the tools watched another — and that failure is
indistinguishable from the truthful message "no sessions here", said about a directory full of them.
pi 1.8.0 added the variable, and the same fidelity argument then demanded the opposite behavior. The
test that asserted the refusal is inverted, with its reason kept, so a later reader knows which side was
argued and what moved it. `PI_XRAY_SESSION_DIR` survives because its job never changed.

### Runtime, and how the CI matrix is chosen

**Node ≥ 22.19**, which is not a decision made here: pi 1.8.0 declares `engines.node >= 22.19.0`, and
because these tools import pi's accounting rather than reimplementing it, pi's floor is ours — a lower
leg could not even install the thing under test.

The matrix follows the project's usual rule: **support what is officially supported**. As of
2026-12-04 that is Node 22 and 24 (maintenance) and 26 (active LTS); Node 20 went EOL on 2026-04-30
and is gone. Node 27 (Current) rides along as a *canary* — `continue-on-error`, so it warns about the
next runtime instead of reddening main. A version leaves the matrix when it goes EOL, or earlier if
dropping it removes a compatibility shim we'd rather not carry; keeping a dead leg "just in case" buys
nothing and costs a slice of every run.

### Portability — Linux is the tested platform; the boundary is drawn item by item

Developed and tested on Linux, and nothing here is Linux-specific *by design*. But "portable" and
"untested" are different claims, and collapsing them is how a project ends up with a confident README
and a confused first Windows user. So:

**Follows pi's rules, and verified on both branches.** Path *comparison* mirrors pi's
`getPathComparisonKey`: resolve with the platform api, fold case on Windows (`c:\pi\sessions` and
`C:\pi\sessions` are one directory there). This is not decoration — the comparison decides whether a
chosen session directory is custom (so files get filtered by their header cwd) or the default spelled
out (so they don't). Because pi reads `process.platform` at call time, a test flips it and asserts
agreement with pi's own `pathsEqual` for both platforms, including the fold. That flip, though, is **not** the same kind of evidence as a Windows run: it was green for weeks while
a real Windows runner disagreed on a `C:\Pi\Sessions` pair. Flipping the platform changes which
comparison is chosen, not how the paths were built — `pi`'s own `getDefaultSessionDirPath` binds `join`
at module scope, so a flipped platform yields a shape no Windows box produces. Simulated branches
cover *decisions* cheaply; they say nothing about *construction*. `PATH` is split on the
platform delimiter and `pi.exe`/`pi.cmd` are searched, so the binary walk-up fallback is not a POSIX
privilege. Tests set timestamps with `utimesSync` rather than GNU `touch -d`.

**The Windows leg of CI is the verification.** `.github/workflows/ci.yml` installs pi from npm and
runs the suite on ubuntu, macOS and windows (three Node versions), with `PI_PACKAGE_DIR` pointing the
tools at the npm copy. On `windows-latest` the fidelity assertions compare our session-directory
encoding and comparison against **pi itself, under real win32** — which is precisely the check that
cannot be done on a Linux box, and the reason the matrix exists rather than being decoration.

**Still mirrored-but-unobserved until that first run: the win32 encoding of a drive letter.** pi's `getDefaultSessionDirPath`
builds with a module-level `join` (bound to the *real* platform) while resolving through the
platform-aware `resolvePath` — so simulating Windows on Linux produces a path shape no Windows system
would ever name. The code applies pi's regex to a win32-resolved path, which is what pi does; it has
not been seen to agree with pi on Windows. Treat it as unverified until the Windows CI leg
has run green once — that run is the difference between a mirrored rule and a checked one.

**The install steps are POSIX.** `ln -s … ~/.pi/agent/bin/pi-ctx` needs Developer Mode or an elevated
`mklink` on Windows, and an extensionless `pi-ctx` would not be executable anyway — the entry points
are `.mjs`, so a Windows user runs `node …\bin\pi-ctx.mjs` or writes a `.cmd` shim. An `install.ps1`
would be welcome and would be written blind from here, which is the honest caveat on it.

**Not a concern: reading a live session.** The reader opens read-only and never appends — that is the
whole reason `loadEntries` is hand-rolled instead of importing pi's loader — so no lock or sharing
behavior is being relied on, on any platform.
- **Reading never creates the session directory.** pi's `getDefaultSessionDir()`
  mkdirs, because pi owns the store; a second reader with that habit leaves a
  directory behind for every cwd it is ever pointed at, turning "there are no
  sessions here" into an empty directory that looks like it always existed.
- **The live leaf is the last entry in file order**, which is how pi infers it on
  resume. If you navigated the tree backwards and stopped without writing, that
  tip is not where pi's cursor is — `--branches` shows every tip, `--leaf` pins
  one.

`shape` is a different kind of number and labelled as one: pi's `estimateTokens`
is chars/4 (images 4800 chars), which runs ~90% of the provider's count on prose.
Shares are normalised over the estimate sum, so read it as *shape*, not a second
total. It is the part of the readout with the most action in it — thinking and
tool output are usually two thirds of a working session, and the system prompt's
bulk (project instructions, tool schemas) is larger than it looks.

## STUCK, and why it is a separate status

A **failed compaction appends nothing** to the session file — no `compaction`
entry, no retry — so a session that cannot compact is *wedged*, not merely full,
and every retry fails the same way. That state is detectable from disk:

> over the threshold, and no `compaction` entry newer than the round that crossed
> it, and nothing has happened for a few minutes.

`STUCK` says exactly that, and the fix: `/compact` with a size cap in the
instructions (`≤6k tokens: frontier list with exit tests, pinned numbers, file
paths`) — manual compaction is not bound by the recovery path that failed. The
usual cause is the summary's own budget: each pass re-emits the *previous*
summary in full and thinking is charged against the same 16 384-token output cap,
so a long session dies at the output limit rather than at the window.

## `/ctx` — the same readout inside pi

`pi-ctx` reads the session file, which costs it two things: a round in flight is invisible
(nothing has been written yet for the messages pi is already carrying), and the leaf has to be
inferred from file order. This is a command in the process that owns both answers.

```sh
ln -s ~/Documents/koodit/pi-xray/ext/ctx.ts ~/.pi/agent/extensions/ctx.ts
```

```
/ctx
  gufo/flash-next · thinking=medium
  217 119 tokens  ███████████████████░░░░░░░░░░░  82.8% of window
  threshold 245 760 (window 262 144 − reserve 16 384) · headroom 28 641 · 88.3% of threshold
  OK — hand `/compact` a size cap before the automatic pass does it for you
  pi's own accounting: last round's usage, plus its estimate of the messages after it.
```

pi's status line already carries a readout — `68.2% / 262k (auto)` — which is share of the
**window**. `/ctx` is the threshold-relative view that will not fit in a status line: headroom
against `window − reserveTokens`, the number that predicts what pi will actually do next, plus
the verdict and the move that goes with it. Both have a place; only one of them says what to do.

**It recomputes nothing about tokens.** `ctx.getContextUsage()` is the value pi's own compaction
check acts on — last round's provider usage plus pi's estimate of the messages that followed it,
taken over pi's projection, and honest about the case where a compaction is the newest entry and
nothing has answered since, which pi returns as `tokens: null` and this displays as *unknown*
rather than as zero. What pi does not hand you is the threshold and the verdict, so those come
from `statusOf` in `lib/context.mjs` — the same function `pi-ctx` calls, which is why `/ctx` and
the CLI cannot show two vocabularies for one state.

The invariant that keeps this safe to load inside a running pi: **the extension imports nothing
from pi's package at runtime.** Its pi import is `import type`, erased — so no second copy of
`calculateContextTokens` loads beside the one pi is running, and the whole command is testable
against a fake `pi` (the test suite does exactly that).

## `pi-salvage` — recover the thinking of turns pi cut off

When a round dies — per-turn output limit, a hand on Esc, a request that fell over — pi
persists the partial assistant message with everything that had streamed to disk,
**including the thinking block**. That work product exists nowhere else: the reply was never
written, and re-deriving it from scratch costs another budget-sized turn, which can cut off
in the same place. Hence the protocol this tool is built for: **dump first, analyze second**.

```
$ pi-salvage
session: ~/.pi/agent/sessions/--home-jje-Documents-lmstudio_mcp-poseman--/2026-10-29T…jsonl
  id         time (UTC)          stop      thinking     text  on
  f952e616   2026-11-26 08:34:49 error            0        0  live
  161e59b9   2026-11-26 07:44:52 aborted        878        0  live
  3612b095   2026-11-24 15:12:03 length      51 402        0  t1
  tips: t1=3612b095 t2=f952e616 (live)
  3 killed turns: 2 on the live branch, 1 not
```

| | |
|---|---|
| `pi-salvage` | list the killed turns of this shell's session |
| `pi-salvage ID…` | dump those turns — exact id or unique prefix |
| `--live` | only the turns still on the branch pi would resume |
| `--branch t1` | only the turns under leaf tip `t1` (or a tip id) |
| `--all` | every session of this directory, one table each |
| `--json` | one object per line |
| `--session FILE`, `--cwd DIR`, `--agent-dir DIR`, `--last`, `--session-dir DIR`, `--any-cwd` | session selection, as in `pi-ctx` |

A **killed turn** is an assistant message whose `stopReason` is `length` (output limit: the
thinking may be complete or mid-flight, and a tool call cut mid-stream is gone — its
arguments never parsed — while the thinking that preceded it is intact), `aborted`, or
`error`. The thinking lives under the block's **`thinking`** key, not `text`; probing `text`
reads it as empty, which is exactly how it hides.

**Do not read `aborted` backwards.** A round killed before its usage report is persisted with
all-zero `usage`, and no zero-usage turn has any other stop reason — but roughly half of all
rounds carry no out-loud text at all (the ordinary thinking→tool-call round) and nearly all of
those log normally. So `aborted` + zeros means *something cancelled this request*, and nothing
more. The content is in the file; the *cause* is not.

### Why the `on` column exists

A session file is a tree, not a log: an aborted round leaves a stub and the retry continues
from the same parent, so `pi-ctx --branches` shows several leaf tips. A flat listing offers a
killed turn from a dead end as an equal candidate with no hint that its branch stops two
rounds later — and *"is this thinking still on my thread?"* is the first question the salvage
protocol needs answered, because it decides whether the dump is a continuation or a
post-mortem. `live` is pi's own inference: the last entry in file order, which is what
`SessionManager._buildIndex` treats as the leaf on resume. `orphan` means the entry reaches no
tip, which happens only when a `parentId` points at something that is not there — and the walk
terminates rather than hanging, so you see the anomaly instead of a stuck tool.

Notes about branches and about turns that stored nothing go to **stderr**, so
`pi-salvage ID > notes.txt` holds nothing but recovered text.

### Lineage, and the gate

Ported 2026-12-03 from `recover-thinking` (Python), archived byte-for-byte at
`tools/legacy/recover-thinking.py`. **The byte-identity gate was retired 2026-12-04**; the archive stays
for what it actually is — the provenance of the behavior, readable in ten lines without going to pi's
source. Matching a frozen reference forever makes it a second specification, and the port is entitled to
diverge validly from a historical artifact (the `on` column already does, as does the exit-code choice
below). The comparison can still be run by hand; nothing in the suite asserts it:

```sh
diff <(python3 tools/legacy/recover-thinking.py --session F 3612b095) \
     <(node bin/pi-salvage.mjs          --session F 3612b095)      # empty
```

What the comparison was protecting is asserted directly in `test.mjs`, against the tool's own contract
rather than against another runtime: the listing's header and column widths pinned literally, one row per
killed turn including the abandoned branch's, and per-shape dumps — thinking and text, text only,
off-branch, and the error round that streamed nothing, which reports itself on stderr instead of
returning an empty document with exit 0. Two deliberate divergences, both priced: exit code
**2** (not 1) for a wrong request — unknown flag, missing file, unknown or ambiguous id — so
that 1 means "nothing there" in both CLIs of this repo; and a missing file is a message rather
than a traceback. The comparison tests skip where `python3` is absent rather than quietly
becoming weaker than the milestone claims.

Unlike `pi-ctx`, **this tool imports nothing from pi** — reading a session is not the same job
as counting tokens — so a pi upgrade that moves the accounting modules cannot break recovery.

## `pi-transcript` — the session as a chat you can hand to another model

A session is mostly tool output the model read once. This renders the **argument** — every
user prompt, every assistant text block, every tool call by name with its arguments — and
shrinks or drops what only mattered at the moment of execution, so a 150 k-token working
session fits somewhere it can be discussed.

```
$ pi-transcript --turns 20 --budget 12000
# transcript of ~/.pi/agent/sessions/--home-…/2026-12-01T…jsonl
# session 01a231ee · cwd ~/proj · 2026-12-01 14:07 → 2026-12-02 23:47 · 1 235 entries, 1 tip
# tools=summary results=none args=40/40/40 thinking=none summaries=1200
# prose: user=full/800/200 text=full/600/200 (recent 5 rounds kept as asked)
# range: last 20 of 30 user turns — other turns exist in the session
# fits the 12 000-token budget by: tool results dropped, argument values capped at 40 chars, …
## 21:14:02 user
Let's try the guarded corner.
### 21:14:19 assistant · gufo/flash-next
    thinking=medium · stop=toolUse
The guard is the cheapest thing that could kill the reversal, so start there.
  → bash({"command":"node --test tests/ropeGates.test.js 2>&1 | tail -20"}) ×3
```

| | |
|---|---|
| `pi-transcript` | transcript of the live branch |
| `--context` | what pi would send *now*, via pi's own `buildSessionProjection` |
| `--budget N` | degrade until it fits, and print which steps it took |
| `--turns N` · `--since WHEN` | render a range: N user turns, `2026-11-26`, or `-6h` |
| `--tools summary\|none\|full` | tool calls (default `summary`: one line each) |
| `--results`, `--args`, `--thinking`, `--user`, `--text` | a **cap** per dimension — see [Caps](#caps-a-bare-number-is-tiered-headn-is-flat) |
| `--summaries head:1200\|none\|full` | compaction summaries — the one dimension that is not tiered |
| defaults | `results 200`, `args 240`, `thinking off`, `summaries 1200`, prose `full` |
| `--all` · `--leaf ID` · `--branches` · `-o FILE` | every session of the directory · a branch · trunk once then each tip · write to a file |

### Caps: a bare number is tiered, `head:N` is flat

Every truncation knob takes the same value grammar, because *how much of this is worth
reading* depends on how old it is — and one dimension having age-awareness while four had flat
caps turned out to be the symmetry tell, not a design.

```
CAP = none | full | head:N | recent:N | N        (a bare N is tiered)
```

A cap is three numbers — `recent`, `mid`, `far` — and the tier is a property of the **round**:
a user prompt and the replies it provoked, measured from the end of the branch. Five rounds are
recent, twenty back and further is the far past, the middle is the argument that survived. The
five is anchored rather than chosen: pi keeps `keepRecentTokens = 20 000` verbatim across a
compaction, and measured over this machine's twelve largest sessions, the rounds that fit in
that window number a median of 5 when a round is counted the way pi counts it (prose, thinking,
tool output, argument payloads) — a median of 34 if you count prose alone.
Cutting a prompt and its answer on different rulers is what the unified tier fixes: half a
pair misreads as a refusal.

| `--thinking 400` | recent 400, then nothing | the draft is for the moment of use; `pi-salvage` is one command away |
| `--results 200` | recent 200, then nothing | read once; the `← bash [5 009 chars]` line survives, carrying the size and the error flag |
| `--user 3000` | recent 3000, mid 800, far 200 | prose keeps its shape — an empty prompt is a hole, not a small prompt |
| `--text 3000` | recent 3000, mid 600, far 200 | as above |
| `--args 240` | recent 240, mid 120, far 60 | never zero: an operation without its arguments is a different fact, not a shorter one |

Caps are **monotone** — older text is never longer than newer — which is what makes
`recent:400` mean "400 where it is live" without each dimension inventing a tail. `head:N` is
the flat form, the same N everywhere including where it no longer says anything, and `full`
means everything. The header prints whichever shape resulted: `thinking=recent:400*`,
`user=3000/800/200`, `args=none` — with `*` on any dimension you set, which the ladder then
never touched.

`none` and a tier's `0` are different questions, and the difference is visible: `none` takes the
dimension out of the document, while a tier's `0` drops only the body — so a default render
still shows `← bash [5 009 chars]` for a settled round. That line is where `isError` lives, and
the `→` line records the intent rather than the outcome.

### It never drops a turn

`--budget` walks a fixed ladder and says which rungs it used, lowering tiers as it goes:
tool results → thinking → argument values → repeated identical calls collapsed (`×3`) → prose,
mid tier first (600–800 chars still reads as argument) → the far past sketched at 200. Nothing
is elided wholesale, because a transcript that drops turns is an abstract with an unnamed
author, and the difference is invisible to a reader who wasn't there.

The recent tier — five rounds, prompt and replies together — is the **floor**. Below it the document says
`OVER budget: 2 728 vs 900 even fully degraded — narrow the range` rather than quietly
producing something that looks like the session. Same honesty for explicit knobs: ask for
`--results full` and the ladder keeps your results and reports the over-shoot; a silent override
would be worse than doing nothing.

### The lever that mattered: argument payloads

`write({path, content})` carries one identifier and one body. For a chat about the session the
body is the least informative byte in the record — the file is on disk, and the assistant text
already explains why it changed. Collapsing `content|newText|oldText|text|data|body|patch` to
`<4 128 chars>` took a 26 MB session's fully-degraded render from **156 k to 97 k tokens** while
keeping every operation and every path. `--args full` is the verbatim escape hatch.

### Ranges, not just budgets

Compression is data-dependent — it is bounded by what the session actually says — so "render any
session under 20 k" was never a property of the corpus, and measured whole-session renders say so:
of nine sessions at 106 k–173 k context, three fit 20 k fully degraded, the rest land at 24 k–40 k
(the worst is 60% prompt-and-reply prose with ~500 reply blocks already under their caps).

What closes the gap is scoping rather than abrasion: the same 173 k session at `--turns 80` renders
at **19 971 and fits**, with every prompt, reply and call of that range intact. So the tool's claim is
**4–7× on the whole session, self-reporting what it did; any budget reachable by a declared range the
document names.**

### `--context` is the working set, and says which one

Transcript mode is the file's record, including work pi's context has already forgotten.
`--context` is what pi would send now — pi's own projection, compaction-truncated and
branch-correct — and it reports the same numbers `pi-ctx` does (`used 217 119 tokens … anchor round
3d20c17e` on the session above), because a readout and an extractor that disagree about which round
is *now* would be indistinguishable from a weird session. A test pins the agreement.

## Tests

`node --test` — no dependencies, no network, and nothing read from `~/.pi/agent` except pi's
own *code*. Two conventions worth knowing before adding one:

- **Fidelity tests assert agreement with pi's functions, not copied numbers**, so a test
  cannot go stale quietly while pi moves. This is how the two defects recorded in
  `briefs/pi-xray.md` were found: a test that restates a rule can only ever catch a violation
  of itself.
- **The `pi-salvage` ↔ legacy comparisons SKIP where `python3` is absent**, and the report
  shows the skip. A comparison that quietly stops running is worse than one that is loudly
  skipped.
- **Cross-tool agreement, on the same fixture.** `pi-transcript --context` must report the same
  `tokens` and the same `usage_round_id` as `pi-ctx --json`. Two tools describing different rounds
  as *now* is indistinguishable from a session behaving oddly, so the word is pinned numerically.
- **Degradation is tested with markers, not with size.** Every prompt and reply in the transcript
  fixture carries a token that must survive the ladder, so a render that got small by dropping
  turns fails — which is the one failure mode a summarising tool must not have, and a byte count
  cannot see it.
- **The extension is driven by a fake `pi`.** `ext/ctx.ts` registers `/ctx` against a stub and
  the tests read the notification it would have shown, which works only because its runtime
  imports are this repo's libraries — type stripping erases the pi import, so importing the
  extension cannot load a second copy of pi beside the one pi is running.
- **A large render must survive a pipe.** Something over 64 KiB is rendered twice, to a pipe and to
  `-o`, and compared. `process.exit()` truncated the pipe at exactly 65 536 bytes *with exit status
  0*; a terminal is synchronous, so no amount of smoke-testing by hand would show it.

```sh
node --test test.mjs        # 64 tests, ~6.7s
```

The suite is the specification, not a safety net: each test states a rule the
tool inherits from pi or a hazard it must not step in. Where the rule is pi's,
the test asserts **agreement with pi's function** (`shouldCompact`,
`estimateContextTokens`, `getDefaultSessionDir`) rather than a copied number, so
it cannot go stale quietly when pi moves. Fixtures are synthetic session JSONL in
a temp dir — the cases worth pinning (all-zero usage, a compaction mid-tree, a
half-written final line, two branch tips, a mid-session model change, a killed round, three
identical tool calls, a range that selects nothing) are rare and unalignable in real files. Model windows come from a fixture `models.json`
via `--agent-dir`, so the suite never reads `~/.pi/agent`.

Two properties worth naming:

- **Read-only.** pi's own `loadEntriesFromFile()` repairs a file lacking a
  trailing newline with `appendFileSync`. Against a session being written right
  now that splices pi's in-progress record in half, so this tool uses its own
  tolerant reader, and a test byte-compares the file before and after.
- **Degenerate inputs answer, not crash.** No settings file, no usage records,
  a model dropped from `models.json`, negative headroom, one-round sessions.

## Status

Working, in daily use. Known limitations, all stated rather than papered over:

- Tied to pi's internal module paths (version printed on every readout; a broken
  import fails loudly with the paths it tried, never silently).
- A round in flight is invisible (the file is written per completed round).
- `shape` shares are heuristic (`estimateTokens` is chars/4).
- `≈ N rounds at median/round` is arithmetic on the last ten deltas, not a
  forecast; one screenshot-heavy round changes the picture.

## Plans

Milestones 1–4 of `briefs/pi-xray.md` are done: the rename, the library split, `pi-salvage`, and
`pi-transcript`. What remains is the open questions at the end of the brief. Current state lives in
`CONTEXT.md`, open items in `DEFERRED.md`.

This repo is about to become **pi-xray**: the same readout plus two sibling tools that read the
same session files — a killed-turn recovery tool and a transcript extractor (`--transcript` for
salvaging a chat with tool output stripped, `--context` for what pi would actually send right
now) — sharing one session-reading core. The design, the reasons, and the milestones are in
[`briefs/pi-xray.md`](briefs/pi-xray.md); open items in [`DEFERRED.md`](DEFERRED.md).

## License

[BSD 2-Clause](LICENSE.md).
