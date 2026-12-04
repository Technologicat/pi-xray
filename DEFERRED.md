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


