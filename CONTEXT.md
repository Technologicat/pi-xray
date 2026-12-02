# CONTEXT — pi-xray

Volatile state only: what is in flight, live facts about the machines, where to touch first.
Design lives in `briefs/`, not-now work in `DEFERRED.md`, durable rules in `~/.pi/agent/AGENTS.md`.

## Right now (2026-12-02)

**Milestone 1 of `briefs/pi-xray.md` is done and pushed** (`e72bb85`): the repo is `pi-xray` on
GitHub and on all three machines; the CLI is still `pi-ctx`. Exit test met — `node --test` 28/28 on
maia, pleione and electra, and a real readout on each from the new path.

**Next: milestone 2** — extract `lib/session.mjs` + `lib/context.mjs`, turn `pi-ctx.mjs` into a thin
renderer. The 28 existing tests are the gate; add one pinning agreement with pi's
`getDefaultSessionDir`/`buildSessionPath` so session discovery has a witness.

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
