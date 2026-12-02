# CONTEXT — pi-xray

Volatile state only: what is in flight, live facts about the machines, where to touch first.
Design lives in `briefs/`, not-now work in `DEFERRED.md`, durable rules in `~/.pi/agent/AGENTS.md`.

## Right now (2026-12-03)

**Milestones 1 and 2 of `briefs/pi-xray.md` are done** — the rename, then the library split into
`lib/session.mjs`, `lib/context.mjs`, `lib/format.mjs`. 33 tests pass; output is byte-identical to the
pre-split tool across every mode.

**Milestone 3 is in flight** — `recover-thinking` → `bin/pi-salvage`. Landed:

- `tools/legacy/recover-thinking.py`, the Python original, archived byte-for-byte (md5 `d9ba5756…`).
  Pristine on purpose: it is the golden reference the byte-identity gate runs against, so a note inside
  it would break the thing it documents. Its provenance goes beside it.
- `pickSessionPath()` in `lib/session.mjs` — the "which session is current" rule, extracted from
  `pi-ctx`'s `main()` when the second consumer appeared. Two implementations of that rule is the
  disagreement this repo exists to prevent.
- `bin/` created; `pi-ctx.mjs` moved to `bin/pi-ctx.mjs`; symlinks retargeted on all three machines.

Still to do: the CLI itself (list + dump + the branch column `pi-salvage` adds over Python), the
acceptance diff against the archived Python on the poseman session that carries **33 killed turns**,
tests (one comparison test skips where `python3` is absent), the docs sweep for the old name, then
retiring `~/.pi/agent/bin/recover-thinking`.

## Live facts

- Paths: repo `~/Documents/koodit/pi-xray`; installed `~/.pi/agent/bin/pi-ctx` → `bin/pi-ctx.mjs`
  (symlink, per machine, not in git — a fresh box needs `fleet-pull pi-xray` plus that one line). Entry
  points keep `.mjs`: without a `package.json` `type`, Node reads an extensionless file as CommonJS and
  the top-level `import` is a syntax error at exec time. The typed name comes from the symlink.
- The session-directory override is **`PI_XRAY_SESSION_DIR`**, honored by every tool in this repo and
  **not a pi variable** — `lib/session.mjs` records why the name refuses both pi's shape and a single
  CLI's.
- pi dist used for imports:
  `~/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist` — pi's own
  accounting is imported, never reimplemented. A pi upgrade that moves these files is the thing that
  breaks this tool first; run the tests after an upgrade.
- Node on the fleet: maia 24.16, pleione 26.13, electra 24.18.
- Session files are read-only here by contract: pi's `loadEntriesFromFile()` appends a newline, which is
  why the reader is hand-rolled and tolerant. Note that `pi-salvage` needs **no pi import at all** —
  reading a session is not the same job as counting tokens — so it starts fast and cannot be broken by
  a pi upgrade that moves the accounting modules.

## Loose ends

- `~/.pi/agent/bin/recover-thinking` is still installed *and* archived in-repo. Retire the loose copy
  when `pi-salvage` is installed; the repo copy is the record from here on.
- The `/ctx` extension idea is filed in `DEFERRED.md`, not built.
