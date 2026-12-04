# Deferred TODOs — pi-xray

Open items for this repo. Convention: see `~/.pi/agent/AGENTS.md` → "Deferred TODO lists".
Designs live in `briefs/`; this file holds pointers and everything not yet thought through.

---

## Open

### `ctx_usage` as a registered pi tool — decided against 2026-12-03; revisit on mid-turn need
The agent-facing case is real — a model's felt sense of context fill is unreliable, so read it —
but the user's ruling closes it: *"call a tool" includes also bash-ing out to `pi-ctx`.* The rule
that makes that happen is in `~/.pi/agent/AGENTS.md`; the capability is already there.

**Corrected price, because the first version of this item had it wrong** — and a wrong price in a
file is how a settled decision gets re-opened for the wrong reason. pi-ai marks `cache_control` on
the system prompt, the **last tool definition**, and the last text content, so a tool schema sits
at the head of the **cached** prefix: re-sent every request, re-paid only on a cache miss. Measured
at ~66 tokens (89 with one optional parameter) against a loadout already carrying pi's own tools.
Local model, so no money in either case.

**The real cost is the one-time loadout change:** pi keeps prompt and tool loadout in the
transcript's first system message and appends deltas, and a transition a provider cannot represent
gets a complete transcript checkpoint that invalidates the cached prefix — the whole-session refill
the user watched on the m97 dashboard after `/reload`.

**Trigger to revisit:** needing the number *within* a round rather than between rounds. The file
lags the live value by roughly the current streaming message, which is why bash is enough today.

**Upstream, outside this repo's boundary:** `toolExposure` is an MCP-only concept, so an extension
tool cannot be codemode-only and zero-schema today. Extension tools reachable from codemode would
make this decision free rather than near-free, and that is pi's call to make.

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

### Tiered truncation: the age tiers should reach every knob — filed 2026-12-03
`pi-transcript`'s ladder keeps the last five prompts and three replies whole and cuts the middle at
600–800 chars, but the age tier exists **only for prose**: `--thinking`, `--results` and `--args` are
flat caps. The symmetry tell says one dimension having age-awareness while four do not is where the
last edit happened to land, not a design. Proposed shape is *one spec, not five knobs*: accept
`recent:400`-style values on any of `--thinking/--results/--args/--user/--text`, and express the
ladder's own tiers in that vocabulary, so a reader can write out what the ladder does by hand.
**The deferral rationale was wrong; the user caught it same day.** I asked for a session where
far-past reasoning at 400 chars is noise — that is ~all of them. The case I couldn't produce is the
*opposite* (far-past reasoning wanted), and it's rare. So the tier is not a variant that has to earn
its keep: once thinking is opted into at all, `recent:N` is the shape that should be its default
meaning, with `head:N` and `full` kept as the flat escapes. Left unfixed tonight only because it
edits a knob surface hours old, not because it waits on data — **status: next-small-job.**
Exit test: a fixture where recent rounds keep thinking heads and far rounds drop them; explicit
`--thinking full` still beats the tier; and the ladder reporting its own tiers in vocabulary a user
can type.

### `/ctx` may show the backend's context window, not the one pi enforces (filed 2026-12-04)

Same session, same model, two numbers: `/context` reported `722.7k / 1 966 080` while `pi-ctx` reported
`231k / 262 144`. `models.json` says `contextWindow: 262144` for `gufo/flash-next`, and the session's own
compaction history agrees (passes at ~246.6k = 262 144 − 16 384 reserve), so **262 144 is the effective
window**. The larger figure is `usage.contextWindow` — the value the provider surfaces — and
`ext/ctx.ts:96` prefers it: `usage.contextWindow || model?.contextWindow`.

Consequence: `/ctx` can render "38% of window" while the harness is at 94% of its own threshold, which is
the one number the extension exists to make readable. Decide, then fix: either show the registry window
(pi's compaction input) and label the provider's as secondary, or show both with the enforced one first.
Not fixed on finding because which-number-is-authoritative is a design call, not a bug sweep.
