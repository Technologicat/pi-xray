# pi-xray — session forensics for [pi](https://pi.dev)

One repo for the small command-line tools that read pi's session files. They share session
discovery, a read-only tolerant reader and branch inference, which is why they live together:
two implementations of "which session is the current one" is an arbitrary pair that fails
silently.

- **`pi-ctx`** — built. The context-usage readout, documented below.
- **`pi-salvage`** — planned. Dump the thinking (and text) of turns pi killed mid-output.
- **`pi-transcript`** — planned. Render a session as a compact transcript, or as a context pack.

Repo and CLI names are deliberately different: the repo is `pi-xray`, the commands stay literal
about what they do, so the installed name on `PATH` remains `pi-ctx`.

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
  pi 1.7.0 · as of 14:27:18 UTC
```

## Install

Node ≥ 20 (whatever pi runs on). One file, no dependencies.

```sh
git clone git@github.com:Technologicat/pi-xray.git ~/Documents/koodit/pi-xray
ln -s ~/Documents/koodit/pi-xray/bin/pi-ctx.mjs ~/.pi/agent/bin/pi-ctx
```

Inside pi this needs no `PATH` edit: pi prepends its agent `bin/` directory to
`PATH` for every shell command it runs (`utils/shell.js`, `getShellEnv`), so
`pi-ctx` is available to the agent immediately — and it picks up
`$PI_SESSION_FILE`, which names the session you are typing in.

In a plain shell outside pi that directory is usually not on `PATH`, so either
call it by path or add a symlink in a directory that is:

```sh
ln -s ~/Documents/koodit/pi-xray/bin/pi-ctx.mjs ~/.local/bin/pi-ctx
```

The tool reads, and never writes; see [Tests](#tests) for why that is a contract
rather than a preference.

Works with pi 1.7.x. It imports pi's accounting functions by path rather than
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

`bin/pi-ctx.mjs` is the CLI: argument parsing, the renderers, and the only place that
exits the process. The parts worth importing live beside it.

| module | holds | never holds |
|---|---|---|
| `lib/session.mjs` | finding pi, the session-directory encoding, the tolerant JSONL reader, the tree walk | rendering; `process.exit` (it throws an `Error` with `exitCode` instead) |
| `lib/context.mjs` | the token accounting, imported from pi; the compaction threshold; model metadata; `statusOf` | the CLI; any guess at a number pi already computes |
| `lib/format.mjs` | number groups, bars, relative time | any knowledge of sessions (it is a leaf) |

The arrows go one way — **no library imports the CLI** — and a test pins that, in the
same way it pins the encoding: the reason for the split is that `pi-salvage` and
`pi-transcript` import the reader and the accounting without acquiring a color table
and an argument parser. A library that reaches back "for just one helper" turns three
tools back into three copies of the same code.

Tests import through `pi-ctx.mjs`'s re-exports (the public surface), so moving a
function between modules is a refactor rather than a breaking change; the library
surface itself is asserted separately.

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
  session you are typing in); `--cwd`, `--last` and `--all` mean "that
  directory's sessions" and deliberately outrank the env var.
- **`$PI_XRAY_SESSION_DIR`** overrides the session directory outright, for every tool in
  this repo (it lives in the shared reader, not in one CLI). The prefix is
  the point: **pi defines no session-directory variable** (pi 1.7.0 has none; it has
  `PI_CODING_AGENT_DIR`, which is the config dir). An override named as though pi
  honored it would have pi writing to one place while this tool read another — and
  that failure looks exactly like "no sessions here", on a directory full of them.
  Ours says whose behavior it changes, which is the difference between an override
  and a lie. Use it for tests, CI, and reading an archived session tree.
- **`cwd` is normalized before it is encoded**, the way pi normalizes it: tilde
  expansion, `file://`, relative-to-`$PWD`, trailing separators. Skipping this does
  not crash — it encodes a directory that does not exist and reports a session full
  of rounds as empty. A test compares the encoding with pi's own function over all
  of those forms.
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

## Tests

```sh
node --test test.mjs        # 28 tests, ~3.2s
```

The suite is the specification, not a safety net: each test states a rule the
tool inherits from pi or a hazard it must not step in. Where the rule is pi's,
the test asserts **agreement with pi's function** (`shouldCompact`,
`estimateContextTokens`, `getDefaultSessionDir`) rather than a copied number, so
it cannot go stale quietly when pi moves. Fixtures are synthetic session JSONL in
a temp dir — the cases worth pinning (all-zero usage, a compaction mid-tree, a
half-written final line, two branch tips, a mid-session model change) are rare
and unalignable in real files. Model windows come from a fixture `models.json`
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

This repo is about to become **pi-xray**: the same readout plus two sibling tools that read the
same session files — a killed-turn recovery tool and a transcript extractor (`--transcript` for
salvaging a chat with tool output stripped, `--context` for what pi would actually send right
now) — sharing one session-reading core. The design, the reasons, and the milestones are in
[`briefs/pi-xray.md`](briefs/pi-xray.md); open items in [`DEFERRED.md`](DEFERRED.md).

## License

[BSD 2-Clause](LICENSE.md).
