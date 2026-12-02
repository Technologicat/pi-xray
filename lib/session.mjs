/**
 * lib/session.mjs — finding pi, and reading pi's session files without touching them.
 *
 * Three jobs, and deliberately nothing else:
 *  1. Locate the installed pi package so the CLI can import pi's accounting (only
 *     lib/context.mjs needs the functions, but the *search* is a filesystem
 *     question, so it lives with the filesystem).
 *  2. Reproduce pi's own session-directory encoding. This has to match pi rather
 *     than be merely reasonable: a directory computed slightly wrong reads someone
 *     else's sessions, or none, and reports both of those as "quiet".
 *  3. Parse a `.jsonl` tolerantly, and answer tree questions — the tips, and the
 *     root..tip path a session is currently on.
 *
 * Nothing here renders, and nothing here exits the process. `findPiDist` throws an
 * Error carrying `exitCode` instead: a library that calls `process.exit()` cannot
 * hand a decision back to a caller who might still have a candidate to try, and the
 * CLI is the only component allowed to end a run.
 *
 * Read-only by contract: pi's own `loadEntriesFromFile()` appends a newline, which
 * is safe for pi and not for a tool pointed at the session you are typing in. That
 * is why `loadEntries` is hand-rolled here rather than imported — the one place
 * this tool deliberately does not reuse pi's code, and the tolerant parse is what
 * makes "run it against the live file" a non-event instead of a hazard.
 */

import { readdirSync, readFileSync, existsSync, statSync, realpathSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

function findPiDist() {
  const candidates = [];
  const push = (dir) => dir && candidates.push(join(dir, "node_modules", PI_PACKAGE));

  if (process.env.PI_MANAGED_INSTALL_ROOT) push(process.env.PI_MANAGED_INSTALL_ROOT);

  const agentInstall = join(homedir(), ".pi", "agent", "install");
  const currentFile = join(agentInstall, "current-version");
  if (existsSync(currentFile)) {
    const version = readFileSync(currentFile, "utf8").split("\n")[0].trim();
    if (version) push(join(agentInstall, "releases", version));
  }
  if (existsSync(join(agentInstall, "releases"))) {
    const newest = readdirSync(join(agentInstall, "releases")).sort().at(-1);
    if (newest) push(join(agentInstall, "releases", newest));
  }
  // npm-global / pnpm / any layout: realpath the `pi` binary and walk up until a
  // node_modules/@earendil-works/pi-coding-agent appears beside an ancestor.
  const whichPi = (() => {
    try {
      // No child_process import for a single `which`: PATH scan is 6 lines and
      // keeps this script dependency-free and instant.
      const exe = process.env.PATH?.split(":").find((d) => {
        try { return existsSync(join(d, "pi")); } catch { return false; }
      });
      return exe ? join(exe, "pi") : null;
    } catch { return null; }
  })();
  if (whichPi) {
    let dir = dirname(whichPi);
    for (let i = 0; i < 8; i++) {
      push(dir);
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  for (const pkg of candidates) {
    const dist = join(pkg, "dist");
    if (existsSync(join(dist, "core", "session-manager.js"))) {
      return { dist, version: readPackageVersion(pkg) };
    }
  }
  throw Object.assign(new Error(`Could not find the pi package (${PI_PACKAGE}).\n`
    + `Looked in:\n${candidates.map((c) => `  ${c}`).join("\n")}\n`
    + `If pi is installed elsewhere, set PI_MANAGED_INSTALL_ROOT to its install root.`),
    { exitCode: 2, kind: "pi-not-found" });
}

function readPackageVersion(pkgDir) {
  try {
    return JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function agentDirFrom(flags) {
  return flags["agent-dir"]
    ?? process.env.PI_CODING_AGENT_DIR
    ?? join(homedir(), ".pi", "agent");
}

/**
 * The session directory for a cwd — pi's rule, plus one override that is ours.
 *
 * `PI_CTX_SESSION_DIR` is **not a pi variable** (verified against pi 1.7.0: no such
 * string anywhere in its dist/). It is deliberately prefixed with `PI_CTX_` rather
 * than named like pi's own, because the previous name here claimed a precedence pi
 * does not implement: anyone who set it would have pi writing to the encoded path
 * while this tool read somewhere else, and the failure looks identical to "this
 * directory has no sessions". Our own prefix says whose behavior it changes — which
 * is the whole difference between an override and a lie. It exists so a test, a CI
 * job, or someone inspecting an archived session tree can point the readout
 * elsewhere without touching a real store.
 */
/**
 * pi's `resolvePath` (utils/paths.js) with its default options, restricted to what
 * the session-directory encoding actually sees on POSIX: tilde expansion (so a
 * quoted `--cwd '~/proj'` names the directory pi would have written), a `file://`
 * URL, and resolution against the process cwd when relative. Trailing separators
 * fall out of `resolve` for free — and that is not a footnote: without it,
 * `/home/u/proj/` encodes as `--home-u-proj---`, a directory that does not exist,
 * and the readout reports a session full of rounds as "nothing here". A test pins
 * this against pi rather than against this comment.
 *
 * Not mirrored: pi's win32 branch (this fleet is Linux; the encoding of a drive
 * letter would want its own tests and its own machine), and the optional unicode
 * -space normalization pi passes for some inputs but not for this one.
 */
function resolveLikePi(p) {
  let s = String(p ?? "");
  if (s === "~") s = homedir();
  else if (s.startsWith("~/")) s = join(homedir(), s.slice(2));
  if (/^file:\/\//.test(s)) s = fileURLToPath(s);
  return resolve(s);
}

function sessionDirFor(cwd, agentDir) {
  if (process.env.PI_CTX_SESSION_DIR) return resolve(process.env.PI_CTX_SESSION_DIR);
  // pi: `--${resolvePath(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
  // Both arguments are resolved, as pi resolves both: agentDir arrives from a flag
  // and is often relative (`--agent-dir ./store`).
  const safe = `--${resolveLikePi(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolveLikePi(agentDir), "sessions", safe);
}

function sessionFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs); // newest first
}

/**
 * Parse a session .jsonl without touching it.
 *
 * Unparseable lines are skipped, not fatal: a round mid-write leaves a partial
 * final line, and a crash can strand one anywhere. Skipping is also what makes
 * it safe to run this against the session you are typing in.
 */
function loadEntries(path) {
  const entries = [];
  const skipped = [];
  const text = readFileSync(path, "utf8");
  text.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try {
      entries.push(JSON.parse(line));
    } catch {
      skipped.push(i + 1);
    }
  });
  return { entries, skipped };
}

/** Every entry that has no children — the tips of the session tree. */
function leafTips(entries) {
  const parents = new Set();
  for (const e of entries) if (e.parentId) parents.add(e.parentId);
  // File order is append order, so the last entry of each branch is its tip;
  // keep first-seen order stable and newest-last for predictable output.
  return entries.filter((e) => e.type !== "session" && !parents.has(e.id));
}

/** Entries on the root..tip path for a given tip (the "branch"). */
function branchOf(entries, leafId) {
  const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id, e]));
  let leaf = leafId ? byId.get(leafId) : entries.at(-1);
  if (!leaf) return [];
  if (leaf.type === "session") leaf = entries.filter((e) => e.type !== "session").at(-1);
  const path = [];
  let cur = leaf;
  while (cur) {
    path.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return path.reverse();
}

/** Session id from the header record (the file name carries it too, but the
 * header is the authoritative copy and survives a rename). */
function headerId(path, entries) {
  const h = entries.find((e) => e.type === "session");
  return h?.id ?? path.split("/").pop().split("_").pop()?.replace(".jsonl", "") ?? null;
}

// Compare *realpaths*. Node resolves the symlink before it sets import.meta.url,
// so the naive `import.meta.url === pathToFileURL(argv[1])` test is false when
// the tool is installed the intended way — a symlink at ~/.pi/agent/bin/pi-ctx
// pointing here — and the tool would then exit 0 having printed nothing. A
// readout that says nothing and claims success is the worst possible failure,
// so this comparison is realpath-on-both-sides and pinned by a test.
const realpathOr = (p) => { try { return realpathSync(p); } catch { return p; } };

// ============================================================================
// Public surface
// ============================================================================
//
// Everything a caller needs to go from "a working directory" to "the entries on
// this branch". `PI_PACKAGE` is exported because a caller that reports a failure
// should name the package it looked for rather than hardcode the string twice.

export {
  PI_PACKAGE, findPiDist, readPackageVersion,
  agentDirFrom, sessionDirFor, sessionFiles,
  loadEntries, leafTips, branchOf, headerId, realpathOr,
};
