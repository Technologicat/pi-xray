# Deferred TODOs — pi-xray

Open items for this repo. Convention: see `~/.pi/agent/AGENTS.md` → "Deferred TODO lists".
Designs live in `briefs/`; this file holds pointers and everything not yet thought through.

---

## Open

### Build the milestone: three tools, one core — 2 of 4 done
**[`briefs/pi-xray.md`](briefs/pi-xray.md)** — design settled 2026-12-01; building 2026-12-02.
**Done:** rename `pi-ctx` → `pi-xray` (GitHub, fleet table, docs, symlinks); the library split
(`lib/session.mjs`, `lib/context.mjs`, `lib/format.mjs`) — 33 tests, byte-identical output, and two
pre-existing defects found by the new tests (a session-dir env var pi never defined; `cwd` encoded
raw). Full notes in the brief.
**Remaining:** port
`recover-thinking` → `bin/pi-salvage` (unversioned today); build `pi-transcript` (the cold-reader
path: session logs small enough to discuss in another frontend). Exit tests per milestone in the
brief.

### Pi session log extractor — filed 2026-10-18, moved here 2026-12-01
Moved from the `lmstudio_mcp` workspace `DEFERRED.md`, because the code it describes belongs to
this repo, not to the artifact workspace. Original wording kept where it still holds.

A counterpart to `cc-log-extract.py` (`~/Documents/koodit/substrate-independent/scripts/`) that
parses pi JSONL sessions (`~/.pi/agent/sessions/**/*.jsonl`) into readable Markdown. Same modes
(`summary`/`edits`/`full`/`none` for tools), same multi-session input, same model-tracking header.

- **Design question, now answered:** the open choice was "`--format pi` on the existing script vs
  a sister script". Neither: a JS tool here (`bin/pi-transcript`), because pi's session schema
  differs enough that the parser logic is non-trivially different anyway (compaction entries,
  thinking levels, model switches, different tool names, a `parentId` tree), and because JS
  reaches pi's own `buildSessionProjection` — which is what makes the `--context` mode possible.
  `cc-log-extract`'s own logic is CC-specific (`message.model` shapes, CC-turn tagging), so a
  shared CLI with a format dispatcher would share almost no code and couple two moving targets.
- **The motivation that sharpened it:** salvage *chats* — logs with tool output stripped, small
  enough to hand to a model in another frontend and discuss what happened in the terminal.
  Proven on Claude Code logs → claude.ai.
- **Reuse rather than rediscover:** `lib/session.mjs` owns session-dir encoding
  (cwd → `--…--`), a read-only tolerant reader (pi's `loadEntriesFromFile()` appends a newline;
  unsafe on a live session), and tree/branch tips. The fidelity trick — import pi's code instead
  of re-deriving it — only works in JS.

### `/ctx` as a pi extension, reusing `lib/context.mjs`
The CLI reads the session JSONL, so a round in flight is invisible and the leaf is inferred from
file order. A pi extension has neither limit — `ctx.sessionManager.getLeafId()` and the
in-memory message list are the live values — and `docs/extensions.md` shows the command path.
The compute core already takes plain data, so the extension is a renderer plus a `/ctx` command,
not a rewrite.
- **Why deferred:** the CLI covers the need today. Worth doing when the in-flight number
  actually matters (long agentic turns), or when `/ctx` beats a shell round trip enough to pay
  for another entry point. Belongs in this repo by the same coupling argument as everything else
  here; pi packaging is a separate question (`docs/packages.md`).

### `pi-transcript` should reuse the reader, not re-read
Milestone 2 made `lib/session.mjs` importable on purpose: the extractor wants the tolerant JSONL
reader, the tree walk and the same branch inference `pi-ctx` uses, so the three tools cannot disagree
about which rounds happened. If that milestone starts re-implementing any of it, the split has
failed and the fact is worth saying out loud.

### `recover-thinking` is unversioned until milestone 3 lands
Two copies on maia (`~/.pi/agent/bin/` and a loose `~/Documents/koodit/recover-thinking`,
identical), one hand-placed on pleione, electra unchecked. The global `~/.pi/agent/AGENTS.md`
documents the tool, so the fleet is told to use something nobody can diff. Fixed by milestone 3;
do not delete the loose copies before the symlink points into the repo.
