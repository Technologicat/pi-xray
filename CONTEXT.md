# CONTEXT — pi-xray

Volatile state only: what is in flight, live facts about the machines, where to touch first.
Design lives in `briefs/`, not-now work in `DEFERRED.md`, durable rules in `~/.pi/agent/AGENTS.md`.

## Right now (2026-12-02)

**Milestones 1 and 2 of `briefs/pi-xray.md` are done** (rename; then the library split into
`lib/session.mjs`, `lib/context.mjs`, `lib/format.mjs`). 33 tests pass; output is byte-identical to
the pre-split tool across every mode.

**Next: milestone 3** — port `recover-thinking` (Python, still unversioned at
`~/.pi/agent/bin/recover-thinking`) to `bin/pi-salvage`, byte-identical dumps plus branch awareness;
then delete the loose script and sweep the docs for the old name.

**Loose ends worth knowing before you start:**
- `pi-ctx.mjs` still sits at the repo root; milestone 3 introduces `bin/`, at which point moving it
  to `bin/pi-ctx` is one `git mv` plus a symlink retarget on three machines. Decide there, not now.

## Live facts

- Paths: repo `~/Documents/koodit/pi-xray`; installed `~/.pi/agent/bin/pi-ctx` → `pi-ctx.mjs`
  (symlink, per machine, not in git — a fresh box needs `fleet-pull pi-xray` plus that one line).
- pi dist used for imports: `~/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist`
  — pi's own accounting is imported, never reimplemented. A pi upgrade that moves these files is the
  thing that breaks this tool first; run the tests after an upgrade.
- Node on the fleet: maia 24.16, pleione 26.13, electra 24.18.
- Session files are read-only here by contract: pi's `loadEntriesFromFile()` appends a newline, which
  is why the reader is hand-rolled and tolerant.

## Loose ends

- `recover-thinking` (Python, unversioned) still lives at `~/.pi/agent/bin/recover-thinking` until
  milestone 3 replaces it with `bin/pi-salvage`.
- The `/ctx` extension idea is filed in `DEFERRED.md`, not built.
