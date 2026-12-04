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

### Windows: four failures left, with the diagnosis done (filed 2026-12-04)

The Windows leg went 63/72 → 66/72 today (file-URL imports, and retiring the Python comparison). Four
remain, and they are **not** one problem:

- **`lib/session.mjs` `resolveLikePi`** — throws `File URL path must be absolute` for a `file://` cwd
  (test 29's hostile input `file:///tmp/from-a-url`). Cause is visible: the helper does
  `fileURLToPath(s)` and on Windows the URL's path `/tmp/from-a-url` is not an absolute Windows path,
  so Node throws instead of the tool degrading. Fix is to try the conversion and pass the string
  through on failure — the encoding only needs a deterministic directory name, not a valid path.
  **One guard, ~3 lines.**
- **Test 30** asserts `PI_XRAY_SESSION_DIR` yields the literal `'/xray-only'`; on Windows `resolve()`
  correctly returns `'D:\xray-only'`. The *expectation* hard-codes a POSIX shape. Build the expected
  value with the platform api, or from a temp dir, and the test says what it means on both. **~3 lines.**
- **Test 38** expects `['new.jsonl','old.jsonl']` while `sessionFiles` returns absolute paths. Same
  class: compare basenames, since the property under test is "only .jsonl, newest first". **~2 lines.**
- **Test 35** is the one real unknown: `samePath` says equal where pi's `pathsEqual` says false for a
  `C:\Pi\Sessions` pair on a real Windows box. The flip-the-platform test has been green for weeks,
  because flipping selects a comparison branch without exercising how the paths were built — the
  README's Portability section now says exactly this. Needs pi's win32 branch read, not guessed
  (`getPathComparisonKey`), and it is the item that may turn out to want a Windows box.

Not scoped here: whether pi's *own* session-dir encoding of a drive letter is what `sessionDirFor`
reproduces. That code comment says pi's win32 branch is "not mirrored", so a mismatch would be a design
question about whether to mirror it at all — see README *Portability*.
