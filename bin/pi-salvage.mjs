#!/usr/bin/env node
/**
 * pi-salvage — read back what a turn had already thought before it was cut off.
 *
 * When a round dies — output limit, an Esc, a request that fell over — pi persists
 * the partial assistant message with everything that had streamed to disk, including
 * the `thinking` block. That work product is on disk and nowhere else: the reply was
 * never written, and re-deriving it from scratch costs another full budget-sized
 * turn (and can cut off again in the same place). So the recovery protocol is
 * *dump first, analyze second*: get the thinking out of the session file before any
 * re-analysis, then continue from the note rather than from a fresh derivation.
 *
 * A killed turn is an assistant message whose `stopReason` is one of:
 *
 *   length    the per-turn output limit was reached. The thinking may be complete or
 *             mid-flight; if the cut landed inside a tool call, the call's arguments
 *             are gone (an incomplete call fails to parse) but the thinking that
 *             preceded it is intact.
 *   aborted   something cancelled the request — usually a hand on Esc.
 *   error     the request itself failed.
 *
 * The thinking text is under the block's `thinking` key, **not** `text` — probing
 * `text` reads it as empty, which is exactly how it hides. Both keys are handled here.
 *
 * Do not read `stopReason: "aborted"` backwards. A round killed before its usage
 * report is persisted with all-zero `usage`, and no zero-usage turn has any other
 * stop reason; but roughly half of all rounds carry no out-loud text at all (the
 * ordinary thinking→tool-call round) and nearly all of those log normally. So
 * "aborted + zeros" means *something cancelled this request* and nothing more — not
 * why. This tool shows you the content; the cause is not in the file.
 *
 * ## Usage
 *
 *   pi-salvage                       LIST the killed turns of this shell's session
 *   pi-salvage ID...                 DUMP those turns (exact id or unique prefix)
 *   pi-salvage --live                LIST only the turns still on the live branch
 *   pi-salvage --branch t2           LIST the turns under leaf tip t2
 *   pi-salvage --all                 LIST across every session of this directory
 *   pi-salvage --json                machine-readable list (one object per line)
 *
 *   --session FILE     a particular .jsonl
 *   --cwd DIR          another working directory's sessions (outranks $PI_SESSION_FILE)
 *   --agent-dir DIR    pi config dir (default $PI_CODING_AGENT_DIR, ~/.pi/agent)
 *   --last             newest session of the directory, ignoring $PI_SESSION_FILE
 *
 * Exit codes: 0 success · 1 nothing to read (no killed turns, no session files) ·
 * 2 the request was wrong (unknown flag, missing file, unknown or ambiguous id).
 *
 * ## Lineage, and the two places this disagrees with the Python original
 *
 * Ported 2026-12-03 from `recover-thinking`, archived pristine at
 * `tools/legacy/recover-thinking.py`. Listing fields, field widths, newest-first
 * order, the dump layout and the id-prefix matching are deliberately unchanged: on a
 * session with killed turns, `diff` between the two is empty, which is this
 * milestone's acceptance test (`test.mjs` runs it wherever `python3` exists). Two
 * deliberate divergences, both priced:
 *
 *   1. **Exit codes.** The Python used 1 for a bad id and for a missing session file.
 *      Here those are 2, matching `pi-ctx`: 1 now means "nothing there" and 2 means
 *      "you asked wrong", and one repo must not give those words two meanings.
 *   2. **A missing file is a message, not a traceback.** Same exit-code argument.
 *
 * What it adds: the `on` column and `--live` / `--branch` / `--all`, below.
 *
 * ## Why the branch column exists
 *
 * A session file is a tree, not a log: an aborted round leaves a stub, a retry
 * continues from the same parent, and `pi-ctx --branches` shows several leaf tips.
 * The Python listing was flat, so in a session with abandoned work it showed a
 * killed turn as an equal candidate with no hint that its branch dead-ends two rounds
 * later — and "is this thinking still on the thread I'm on?" is the first question
 * the salvage protocol needs answered, because it decides whether the dump is a
 * continuation or a post-mortem. The branch rule is `lib/session.mjs`'s, the same one
 * `pi-ctx` uses: pi infers the live leaf as the last entry in file order on resume, so
 * that is `live` here.
 *
 * Read-only against live session files by contract — nothing here writes, and unlike
 * the readout this tool needs no import of pi's own modules, so a pi upgrade that
 * moves the accounting code cannot break recovery.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  pickSessionPath, agentDirFrom, sessionDirFor, resolveSessionDir, sessionFiles,
  loadEntries, leafTips, branchOf, headerId, realpathOr,
} from "../lib/session.mjs";
import { shortId } from "../lib/format.mjs";

const KILLED = new Set(["length", "aborted", "error"]);

function fail(code, msg) {
  process.stderr.write(`pi-salvage: ${msg}\n`);
  process.exit(code);
}

/**
 * Character count as Python's `len()` counts them.
 *
 * The sizes in the listing are the index you choose a turn by, so they have to be
 * the same numbers the Python tool printed. `.length` counts UTF-16 code units and
 * counts an emoji or a math alphanumeric as 2; `len()` counts code points. A thinking
 * block containing one astral character would otherwise report a size that is not the
 * size, in the one column whose whole job is to be true.
 */
const charLen = (s) => Array.from(s ?? "").length;

/** The thinking/text character totals of one assistant message (blocks of other kinds ignored). */
function sizes(m) {
  let thinking = 0, text = 0;
  for (const b of m?.content ?? []) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "thinking") thinking += charLen(b.thinking);
    else if (b.type === "text") text += charLen(b.text);
  }
  return { thinking, text };
}

/** Assistant messages that were cut short, newest first — file order reversed. */
function killedTurns(entries) {
  const out = [];
  for (const e of entries) {
    const m = e.message;
    if (e.type !== "message" || m?.role !== "assistant") continue;
    if (!KILLED.has(m.stopReason)) continue;
    out.push(e);
  }
  return out.reverse();
}

/**
 * Leaf tips with labels, and which entries each one contains.
 *
 * `live` is pi's own inference — the last entry in file order, since that is what
 * `SessionManager._buildIndex` treats as the leaf on resume. Naming tips `t1…tn` in
 * leaf order gives `--branch t2` something to type, and keeps the column narrow when
 * a session has a dozen tips after a long afternoon of retries.
 */
function branchIndex(entries) {
  const tips = leafTips(entries);
  const liveId = entries.filter((e) => e.type !== "session").at(-1)?.id;
  const branches = tips.map((t, i) => ({
    id: t.id,
    label: `t${i + 1}`,
    live: t.id === liveId,
    ids: new Set(branchOf(entries, t.id).map((e) => e.id)),
  }));
  return { branches, liveId };
}

/**
 * Which branches contain an entry, as the `on` column.
 *
 * Single tip (the common case) → `live`, because that is the fact that matters and
 * `t1` would make the reader go look for a second tip that isn't there. Several tips →
 * the labels, or `all` when it is an ancestor of every one of them (the shared trunk,
 * which is every turn before the fork). `orphan` means the entry reaches no tip, which
 * happens only if the file has a `parentId` pointing at something that isn't there —
 * worth naming out loud rather than reporting as a branch.
 */
function whereIs(id, branches) {
  const hits = branches.filter((b) => b.ids.has(id));
  if (!hits.length) return "orphan";
  if (branches.length === 1) return hits[0].live ? "live" : hits[0].label;
  if (hits.length === branches.length) return "all";
  if (hits.length === 1 && hits[0].live) return "live";
  return hits.map((b) => b.label).join(",");
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/**
 * The row layout, stated once. Widths and alignments are the Python tool's
 * (`{id:<10} {time:<19} {stop:<8} {thinking:>9} {text:>8}`, two leading spaces, single
 * spaces between fields), which makes its listing a literal prefix of ours and the
 * byte-comparison of the two a one-line test.
 *
 * Built from one table rather than hand-counted in two places: a header whose widths
 * drifted from the rows is the exact defect the Python version dodged by writing the
 * f-string twice, and the column you would insert `on` into — between `stop` and the
 * sizes, where it reads best — is precisely the one the prefix property forbids. It
 * goes at the end.
 */
const FIELDS = [
  ["id", 10, "left"], ["time (UTC)", 19, "left"], ["stop", 8, "left"],
  ["thinking", 9, "right"], ["text", 8, "right"],
];
const pad = (v, w, how) => (how === "right" ? String(v).padStart(w) : String(v).padEnd(w));
const formatRow = (values) => "  " + values.map((v, i) => pad(v, FIELDS[i][1], FIELDS[i][2])).join(" ");
const HEADER = formatRow(FIELDS.map((f) => f[0]));

function row(entry, branches) {
  const m = entry.message;
  const { thinking, text } = sizes(m);
  const t = String(entry.timestamp ?? "").slice(0, 19).replace("T", " ");
  return {
    base: formatRow([entry.id, t, m.stopReason, thinking, text]),
    on: whereIs(entry.id, branches),
    thinking, text, entry,
  };
}

/** The Python tool's dump, byte for byte: header line, then each non-empty block. */
function dump(entry) {
  const m = entry.message;
  const lines = [`=== killed turn ${entry.id} ${entry.timestamp} stop=${m.stopReason} ===`];
  for (const b of m?.content ?? []) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "thinking" && b.thinking) {
      lines.push(`--- thinking (${charLen(b.thinking)} chars) ---`, b.thinking);
    } else if (b.type === "text" && b.text) {
      lines.push(`--- text (${charLen(b.text)} chars) ---`, b.text);
    }
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const WITH_VALUE = new Set(["session", "cwd", "agent-dir", "branch", "session-dir"]);
const BOOL = new Set(["live", "all", "json", "last", "help", "any-cwd"]);

function parseArgs(argv) {
  const flags = {};
  const ids = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { ids.push(a); continue; }
    const key = a.slice(2);
    const eq = key.indexOf("=");
    if (eq !== -1) { flags[key.slice(0, eq)] = key.slice(eq + 1); continue; }
    if (BOOL.has(key)) { flags[key] = true; continue; }
    if (WITH_VALUE.has(key)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) fail(2, `--${key} needs a value`);
      flags[key] = v;
      i++;
      continue;
    }
    fail(2, `unknown flag --${key}\nTry: pi-salvage --help`);
  }
  return { flags, ids };
}

const HELP = `pi-salvage — recover the thinking of turns pi cut off mid-round

  pi-salvage                    list the killed turns of this shell's session
  pi-salvage ID...              dump those turns (exact id or a unique prefix)
  pi-salvage --live             only the turns still on the live branch
  pi-salvage --branch t2        only the turns under leaf tip t2 (or a tip id)
  pi-salvage --all              every session of this directory
  pi-salvage --json             one machine-readable object per line

  --session FILE     a particular .jsonl
  --cwd DIR          another directory's sessions (outranks $PI_SESSION_FILE)
  --session-dir DIR  custom session store (pi 1.8.0; see --help of pi-ctx for why
                     pi's own flag is invisible to us)
  --any-cwd          in a custom store, every project's files, not only this cwd's
  --agent-dir DIR    pi config dir (default $PI_CODING_AGENT_DIR, ~/.pi/agent)
  --last             newest session of the directory, ignoring $PI_SESSION_FILE

Killed = an assistant message with stopReason length (output limit), aborted, or
error. The thinking is stored under the block's "thinking" key, not "text", and it
survives the cut — which is the whole reason to dump before re-deriving.

The "on" column names the leaf tip(s) each turn lies under; "live" is the branch pi
would resume. Dumps go to stdout, notes about branches and empty turns to stderr, so
piping a dump to a file gives you exactly the recovered text.`;

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/** Resolve `--branch` against the tip labels and tip ids, prefix included. */
function pickBranch(spec, branches) {
  if (spec === undefined) return null;
  const exact = branches.find((b) => b.label === spec || b.id === spec);
  if (exact) return exact;
  const hits = branches.filter((b) => b.id.startsWith(spec));
  if (hits.length === 1) return hits[0];
  fail(2, `${hits.length ? "ambiguous" : "no"} branch ${spec}\n  tips: `
    + branches.map((b) => `${b.label}=${b.id}${b.live ? " (live)" : ""}`).join(" "));
}

/** Resolve a turn id exactly, then by unique prefix — the Python tool's rule. */
function findTurn(arg, turns) {
  const exact = turns.find((e) => e.id === arg);
  if (exact) return exact;
  const hits = turns.filter((e) => String(e.id).startsWith(arg));
  if (hits.length === 1) return hits[0];
  fail(2, `${hits.length ? "ambiguous" : "no match"} id ${arg}`
    + `\n  killed-turn ids: ${turns.map((e) => e.id).join(", ")}`);
}

async function main() {
  const { flags, ids } = parseArgs(process.argv.slice(2));
  if (flags.help) { process.stdout.write(HELP + "\n"); return 0; }

  const agentDir = agentDirFrom(flags);
  const cwd = resolve(flags.cwd ?? process.cwd());
  const honorEnv = !flags.cwd && !flags.last && !flags.all
    && !flags["session-dir"] && !flags["any-cwd"];

  /**
   * One session's listing: filter its killed turns, print them, hand the rows back.
   *
   * Filters are applied here rather than at the call sites because `--live` and
   * `--branch` need the tree, and the tree belongs to a file: a session's tips are not
   * comparable across files, so a filter that straddled both would have to guess which
   * `t2` you meant.
   */
  function listSession(path, entries, { header }) {
    if (!entries.length) return { path, rows: [], branches: [] };
    const { branches } = branchIndex(entries);
    const wanted = pickBranch(flags.branch, branches);
    let turns = killedTurns(entries);
    if (flags.live) {
      const live = branches.find((b) => b.live);
      turns = turns.filter((e) => live && live.ids.has(e.id));
    } else if (wanted) {
      turns = turns.filter((e) => wanted.ids.has(e.id));
    }
    const rows = turns.map((e) => row(e, branches));

    // Nothing to show → no `session:` line either. In --all that would announce an
    // empty block for every quiet session in the directory, which reads as a bug.
    if (rows.length && header && !flags.json) process.stdout.write(`session: ${path}\n`);

    if (flags.json) {
      const session = flags.all ? headerId(path, entries) : undefined;
      for (const r of rows) {
        process.stdout.write(JSON.stringify({
          // Key order matches the Python tool's json.dumps output; the extras come after,
          // so an old reader parsing the first five fields still parses ours.
          id: r.entry.id, timestamp: r.entry.timestamp, stop: r.entry.message.stopReason,
          thinking: r.thinking, text: r.text,
          on: r.on, live: r.on === "live",
          ...(session ? { session } : {}),
        }) + "\n");
      }
    } else if (rows.length) {
      process.stdout.write(HEADER + "  on\n");
      for (const r of rows) process.stdout.write(`${r.base}  ${r.on}\n`);
      // A legend only when there is more than one tip to tell apart — with one tip the
      // column already says "live", and a legend would imply otherwise.
      if (branches.length > 1) {
        process.stdout.write("  tips: " + branches.map((b) =>
          `${b.label}=${shortId(b.id)}${b.live ? " (live)" : ""}`).join(" ") + "\n");
      }
    }
    return { path, rows, branches };
  }

  // `--all` is a separate shape on purpose: the same table repeated under the same
  // `session:` header, rather than a new column. Two layouts in one tool is the kind
  // of asymmetry that makes output hard to read and harder to diff.
  if (flags.all) {
    const { dir, filterCwd } = resolveSessionDir({ cwd, agentDir, flags });
    const files = sessionFiles(dir, filterCwd);
    if (!files.length) {
      fail(1, filterCwd
        ? `no session files for ${cwd} in ${dir}\n(try --any-cwd to list the whole store, --cwd DIR, or --session FILE)`
        : `no session files in ${dir}\n(try --cwd DIR, --session-dir DIR, or --session FILE)`);
    }
    let total = 0;
    for (const f of files) {
      const { rows } = listSession(f, loadEntries(f).entries, { header: true });
      total += rows.length;
    }
    if (!total) { process.stderr.write(`pi-salvage: no killed turns in ${dir}\n`); return 1; }
    return 0;
  }

  const path = pickSessionPath({ session: flags.session, cwd, agentDir, honorEnv, flags });
  const { entries } = loadEntries(path);
  if (!entries.length) fail(1, `${path} has no parseable entries`);
  const { branches } = branchIndex(entries);
  const turns = killedTurns(entries);
  if (!turns.length) {
    process.stderr.write(`pi-salvage: no killed turns in ${path}\n`);
    return 1;
  }

  // ---- DUMP mode -----------------------------------------------------------
  if (ids.length) {
    for (const arg of ids) {
      const entry = findTurn(arg, turns);
      process.stdout.write(dump(entry));
      // Notes go to stderr so `pi-salvage ID > file` holds nothing but recovered text.
      const on = whereIs(entry.id, branches);
      const { thinking, text } = sizes(entry.message);
      if (!thinking && !text) {
        process.stderr.write(`pi-salvage: turn ${entry.id} stored no thinking and no text `
          + `(${entry.message.stopReason}) — the round died before anything streamed.\n`);
      }
      if (branches.length > 1 && on !== "live") {
        const live = branches.find((b) => b.live);
        process.stderr.write(`pi-salvage: turn ${entry.id} is on branch ${on}; `
          + `the live branch is ${live ? live.label : "?"} (${branches.length} tips). `
          + `If this thinking is dead work, say so before continuing from it.\n`);
      }
    }
    return 0;
  }

  // ---- LIST mode -----------------------------------------------------------
  const { rows } = listSession(path, entries, { header: true });
  if (!rows.length) {
    process.stderr.write(`pi-salvage: no killed turns in ${path}`
      + `${flags.live ? " on the live branch" : ""}\n`);
    return 1;
  }
  if (!flags.json && branches.length > 1) {
    const live = rows.filter((r) => r.on === "live").length;
    process.stdout.write(`  ${rows.length} killed turns: ${live} on the live branch, `
      + `${rows.length - live} not\n`);
  }
  return 0;
}

// `node bin/pi-salvage` and the installed symlink `~/.pi/agent/bin/pi-salvage` are both
// entry points; importing this module from a test is not. Node resolves a symlink before
// setting import.meta.url, which is why the comparison is on realpaths — without it the
// installed tool prints nothing and exits 0, the worst pairing of failure and signal.
const IS_MAIN = !!process.argv[1]
  && realpathOr(fileURLToPath(import.meta.url)) === realpathOr(process.argv[1]);
if (IS_MAIN) {
  main().then((code) => process.exit(code ?? 0)).catch((err) => {
    if (err?.exitCode) {
      process.stderr.write(`pi-salvage: ${err.message}\n`);
      process.exit(err.exitCode);
    }
    process.stderr.write(`pi-salvage: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
