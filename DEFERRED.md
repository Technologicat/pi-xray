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


### Windows: 70/72 now; two left, one of them wants a Windows box (filed 2026-12-04)

Six rounds took the leg from 63/72 to 70/72. Landed and pushed: file-URL imports at all six call sites,
the `split("/")` test reductions (basename, spelled as a lambda — `.map(basename)` passes the index as
basename's *suffix* argument), the platform-literal session-dir assertion, a `file://` cwd that now
refuses where pi refuses, and the `cmd` quoting chain (verbatim arguments, then the outer pair `/s`
strips).

Two remain, and neither is an edit I can verify from Linux:

- **The `.cmd` shim cannot find its own directory.** It is located and runs, but `%~dp0` expanded to the
  *caller's* cwd (the repo root) rather than the batch file's directory, so it looked for
  `pi-ctx.mjs` one level up: `Error: Cannot find module D:\a\pi-xray\pi-xray\pi-ctx.mjs`. Either
  `%0` under a PATH lookup does not carry the resolved path the way the usual account claims, or the
  wrapper quotes change how cmd resolves it — and each guess costs a CI round trip that only Windows
  can answer. Candidates, cheapest first: (a) invoke the shim by **absolute path** in the test, which
  tests the shim but not PATH lookup; (b) make the shim probe — `if not exist "%~dp0pi-ctx.mjs"` then
  try `..\bin\`; (c) install by *copying* the shim into a PATH directory with the repo path written
  into it, which is what npm's `.cmd` shims effectively are. (c) is the most robust and the least like
  a symlink install.
- **Test 35, the drive-letter pair.** `samePath` says equal where pi's `pathsEqual` says false on a real
  Windows box. pi's implementation has been read and quoted — `getPathComparisonKey` is
  `getPlatformPathApi().resolve(p)`, lowercased when the api is win32 — so folding is *not* the
  disagreement. The remaining suspect is how the api is selected (call time vs module load) and what
  `resolve` does with a POSIX-shaped input on win32. This is the item that plausibly needs the platform
  rather than more reading.

Windows stays documented as *in progress*, not supported. The CI question that follows from stopping
here — keep the leg red as a signal, or make it advisory until these two close — is a call for the
owner, not a default.
