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

import { readdirSync, readFileSync, existsSync, statSync, realpathSync, openSync, readSync, closeSync } from "node:fs";
import { join, dirname, resolve, isAbsolute, win32, posix } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

function findPiDist() {
  const candidates = [];
  const push = (dir) => dir && candidates.push(join(dir, "node_modules", PI_PACKAGE));

  // pi's own override, documented in docs/environment-variables.md ("useful for
  // Nix/Guix store paths"). Honoring it costs one line and is the difference
  // between working on a packaged install and explaining why it does not.
  if (process.env.PI_PACKAGE_DIR) candidates.push(process.env.PI_PACKAGE_DIR);

  if (process.env.PI_MANAGED_INSTALL_ROOT) push(process.env.PI_MANAGED_INSTALL_ROOT);

  const agentInstall = join(homedir(), ".pi", "agent", "install");
  const currentFile = join(agentInstall, "current-version");
  if (existsSync(currentFile)) {
    const version = readFileSync(currentFile, "utf8").split("\n")[0].trim();
    if (version) push(join(agentInstall, "releases", version));
  }
  if (existsSync(join(agentInstall, "releases"))) {
    const newest = newestRelease(join(agentInstall, "releases"));
    if (newest) push(join(agentInstall, "releases", newest));
  }
  // npm-global / pnpm / any layout: realpath the `pi` binary and walk up until a
  // node_modules/@earendil-works/pi-coding-agent appears beside an ancestor.
  const whichPi = (() => {
    try {
      // No child_process import for a single `which`: PATH scan is 6 lines and
      // keeps this script dependency-free and instant.
      // ";" on Windows, ":" elsewhere (`path.delimiter`, inlined to keep this import-free at the
      // call site), and the thing on PATH is `pi.exe`/`pi.cmd` there rather than a bare `pi`.
      const delim = process.platform === "win32" ? ";" : ":";
      const names = process.platform === "win32" ? ["pi.exe", "pi.cmd", "pi"] : ["pi"];
      const found = process.env.PATH?.split(delim).find((d) => {
        try { return names.some((n) => existsSync(join(d, n))); } catch { return false; }
      });
      const exe = found;
      return exe ? join(exe, names[0]) : null;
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

/**
 * The newest release directory, compared as a version and not as a string.
 *
 * A fallback has to be right on its own terms: `current-version` is the first choice and
 * usually correct, but when it is missing (unmanaged install, half-finished update) this
 * is what decides which pi's accounting we import. Lexicographic order puts `1.10.0`
 * below `1.9.0`, so a string sort silently reads the *older* release the day the fleet
 * crosses double digits — and "older dist imported, numbers slightly off" is not a
 * failure that announces itself. Non-numeric names sort low, so a `dev` directory never
 * wins over a real release.
 */
function newestRelease(dir) {
  const key = (n) => n.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  return readdirSync(dir)
    .filter((n) => /^\d/.test(n))
    .sort((a, b) => {
      const x = key(a), y = key(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] ?? -1) !== (y[i] ?? -1)) return (x[i] ?? -1) - (y[i] ?? -1);
      }
      return 0;
    })
    .at(-1);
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
 * Two selectors, and the history of the second is worth keeping because it reversed.
 *
 * **pi's own (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, the `sessionDir`
 * setting).** Under pi 1.7.0 this repo *refused* a variable of that name: the string
 * appeared nowhere in pi's dist/, so honoring it would have been a claim about who is
 * listening — pi keeps writing to the encoded path while the reader watches an empty
 * directory and reports "no sessions" about a store full of them. pi 1.8.0 added the
 * variable, the setting and `SessionManager.getCustomSessionDir()`, and the same
 * fidelity argument now runs the other way: pi really does write elsewhere, so a tool
 * that reads only the encoded path is reading the wrong place. See
 * `resolveSessionDir` for what the feature actually changes, and the inverted test for
 * the assertion that used to demand the refusal.
 *
 * **Ours (`PI_XRAY_SESSION_DIR`).** Still not a pi variable, and the prefix is the
 * point: it says *read exactly this directory and nothing else*, which is not what
 * pi's selector means (pi's chooses a store and then filters it by cwd). A test, a CI
 * job, or someone reading an archived session tree can point every tool in this repo
 * at a directory without touching a real store — and it outranks pi's three selectors,
 * because "exactly this" is the more specific instruction.
 *
 * The name also got widened once already, from `PI_CTX_SESSION_DIR`, the moment a
 * second tool appeared; the same reasoning moved the session-picking rule *into* shared
 * code rather than copying it out.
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
  if (/^file:\/\//.test(s)) {
    // People paste file:// URLs, so one is accepted where it means something.
    // pi refuses it: normalizePath → fileURLToPath throws for a URL path that is not an absolute
    // Windows path. Refusing is the right behavior *because* the tool's contract is to name the
    // directory pi uses — a URL we tolerantly encode names a directory pi will never write, so the
    // readout would report "no sessions" about a place that does not exist, which is a wrong answer
    // delivered politely. Same error, plainer words.
    try { s = fileURLToPath(s); }
    catch (e) { throw new Error(`cannot use ${JSON.stringify(String(p))} as a cwd on this platform: ${e.message}`); }
  }
  return resolve(s); // node's platform-bound resolve, as pi's resolvePath uses
}

function sessionDirFor(cwd, agentDir) {
  // pi: `--${resolvePath(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
  // Both arguments are resolved, as pi resolves both: agentDir arrives from a flag
  // and is often relative (`--agent-dir ./store`).
  const safe = `--${resolveLikePi(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolveLikePi(agentDir), "sessions", safe);
}

/**
 * `node:path` rules for the current platform, read at call time.
 *
 * pi does exactly this (`getPlatformPathApi` in utils/paths.js), and for the same reason: the
 * alternative is a module-level binding that pretends the platform is decided at import time. Because
 * pi reads it per call, the platform can be simulated in a test — which is how the case-fold below is
 * exercised without a Windows box. On Linux and macOS this is the same object node's default exports,
 * so nothing about today's behavior moves.
 *
 * Used for *comparison* only. pi's `resolvePath` — the one behind the session-directory encoding —
 * uses node's platform-bound `resolve`, and `getDefaultSessionDirPath` builds with a module-level
 * `join`. Both are win32 on Windows, so this matters nowhere except under simulation, where mixing
 * the two would produce a path shape no real system has. Mirrored as it is, not "improved".
 */
function pathApi() {
  return process.platform === "win32" ? win32 : posix;
}

/**
 * Path equality the way pi compares paths (its `getPathComparisonKey`): resolved, and **case-folded
 * on Windows**, because `c:\pi\sessions` and `C:\pi\sessions` are one directory there.
 *
 * This is not cosmetic. The comparison decides whether a chosen session directory is "custom" (and
 * therefore needs filtering by the cwd in each file) or just the default spelled out (no filter).
 * Exact string equality would call the same directory two different things when the drive letter
 * differs in case — and the symptom is the quiet one: a store filtered when it should not be, or
 * offered unfiltered when it should. NTFS per-directory case sensitivity exists but is a WSL-interop
 * corner; pi ignores it and so do we, with the same reason on record.
 */
function pathComparisonKey(p) {
  const r = pathApi().resolve(p);
  return pathApi() === win32 ? r.toLowerCase() : r;
}

/** pi's `pathsEqual`, via the same key. Deliberately *not* `resolveLikePi`: pi compares with
 *  `getPathComparisonKey`, which resolves through the platform api and folds case on Windows, and
 *  does no tilde expansion (callers hand it expanded values). Mirroring the asymmetry is the point —
 *  a "cleaner" symmetric version here would be a second rule, and the two would drift on the one
 *  platform where they differ. A test drives both sides under a simulated win32 and asserts they
 *  still answer alike, including the case-fold. */
function samePath(a, b) {
  return pathComparisonKey(a) === pathComparisonKey(b);
}

/**
 * The `sessionDir` entry of pi's settings.json, or undefined.
 *
 * Tolerant by necessity: this is pi's file, it can be mid-write or contain a syntax
 * error, and a read-only forensics tool should not be the third reader to die on it.
 * A settings file we cannot parse means "no setting", which is the same answer as an
 * absent one and degrades to the encoded default.
 */
function settingsSessionDir(agentDir) {
  try {
    const j = JSON.parse(readFileSync(join(resolveLikePi(agentDir), "settings.json"), "utf8"));
    return typeof j?.sessionDir === "string" && j.sessionDir.trim() ? j.sessionDir.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where the sessions for a cwd actually live, in pi's precedence.
 *
 * What pi 1.8.0 changed is not just "another directory is possible" — it is the
 * **shape**. Sessions go into the chosen directory *flat*, with no per-cwd subfolder,
 * so one store can hold several projects and the directory name stops identifying the
 * project. pi's answer (`SessionManager.list`, `sessionCwdMatches`) is to read the cwd
 * out of each file's header and drop the files that do not match — an absent or empty
 * cwd matches nothing — and to treat a chosen directory equal to the cwd's own default
 * as ordinary default storage, where the directory already is the filter.
 *
 * Both halves are mirrored, because the second one is what keeps `--session-dir
 * ~/.pi/agent/sessions/<this project>` working: filtering a per-cwd store by header cwd
 * would drop files pi itself lists, and a file with no cwd in its header is legal there.
 *
 * Returns `{ dir, custom, filterCwd, source }`:
 *   `dir`       where to look — resolving never creates anything
 *   `custom`    a chosen directory is in play (and differs from the default)
 *   `filterCwd` the resolved cwd to filter files by, or null for no filter
 *   `source`    which selector answered, so the readout can say where the answer came from
 *
 * Two limits worth stating to a cold reader. `--session-dir` here is **this tool's**
 * flag, not pi's: pi's is process-local and invisible from outside, so when someone
 * launches `pi --session-dir X` without also setting the env var or the setting, the
 * only way to read those sessions is to pass the same directory here. And resolution is
 * per-selector, because pi's is: the setting resolves from the session cwd (documented),
 * the flag and the env var from the process cwd — which is the same directory whenever
 * the tool is run where the session was started, and different otherwise.
 */
function resolveSessionDir({ cwd, agentDir, flags = {}, env = process.env, readSettings = true }) {
  const def = sessionDirFor(cwd, agentDir);

  // Ours first, and unfiltered: "exactly this directory" is a statement about the
  // store, not about a project inside it.
  if (env.PI_XRAY_SESSION_DIR) {
    return { dir: resolve(env.PI_XRAY_SESSION_DIR), custom: true, filterCwd: null, source: "PI_XRAY_SESSION_DIR" };
  }

  const candidates = [
    ["--session-dir", flags["session-dir"]],
    ["PI_CODING_AGENT_SESSION_DIR", env.PI_CODING_AGENT_SESSION_DIR],
    ["settings.json", readSettings ? settingsSessionDir(agentDir) : undefined],
  ];
  for (const [source, raw] of candidates) {
    if (!raw) continue;
    const dir = isAbsolute(String(raw)) || String(raw).startsWith("~")
      ? resolveLikePi(raw)
      : resolve(resolveLikePi(cwd), String(raw));
    // pi normalizes a custom directory equal to the default away (pathsEqual in the
    // SessionManager constructor), and `list()` recomputes the same condition; match it.
    if (samePath(dir, def)) return { dir: def, custom: false, filterCwd: null, source };
    return { dir, custom: true, filterCwd: flags["any-cwd"] ? null : resolveLikePi(cwd), source };
  }
  return { dir: def, custom: false, filterCwd: null, source: "default" };
}

/**
 * The cwd a session file claims, from its header record, without loading the file.
 *
 * Bounded at 1 MiB — the same order as pi's `MAX_SESSION_HEADER_SCAN_BYTES` — because a
 * custom store may hold dozens of multi-megabyte sessions and the header is the first
 * line of each: reading them whole turns a listing into a stall. The first `type:
 * "session"` record wins and other records are skipped, so a file whose header is not
 * line 1 (hand-edited, repaired) still answers; a file with no header record at all
 * answers undefined, which pi's own filter also excludes.
 */
function sessionCwdOf(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(1024 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e && e.type === "session") {
        return typeof e.cwd === "string" && e.cwd !== "" ? e.cwd : undefined;
      }
    }
  } catch {
    return undefined; // unreadable is "claims nothing", not "an error": a listing
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}

/**
 * The session files of a directory, newest first, optionally narrowed to one project.
 *
 * `filterCwd` is what a *custom* store needs: the directory is a mixture, so keep only
 * the files whose header claims that cwd. An absent or empty cwd does not match, which
 * is pi's rule (`sessionCwdMatches`) rather than a judgment of ours, and it is the
 * conservative direction — an unattributable file is not silently offered as yours.
 */
function sessionFiles(dir, filterCwd = null) {
  if (!existsSync(dir)) return [];
  let files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
  if (filterCwd) {
    files = files.filter((p) => {
      const c = sessionCwdOf(p);
      return c !== undefined && samePath(c, filterCwd);
    });
  }
  return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

/**
 * Parse a session .jsonl without touching it.
 *
 * Unparseable lines are skipped, not fatal: a round mid-write leaves a partial
 * final line, and a crash can strand one anywhere. Skipping is also what makes
 * it safe to run this against the session you are typing in.
 */
/**
 * Which session file to read — the rule every tool in this repo uses.
 *
 * Precedence: an explicit file > the live session of this shell (and only for the
 * bare invocation) > the newest `.jsonl` of the target directory.
 *
 * This was pi-ctx's private logic in `main()` until `pi-salvage` needed the same
 * answer. "Which session is current" is the rule that goes wrong in pairs: two
 * implementations drift, and the readout and the salvage tool then disagree about
 * which rounds the session contains — the one disagreement a forensics tool cannot
 * afford. The brief names exactly this coupling as the reason the repo is one repo,
 * so the second consumer is the moment to extract it, not the moment to copy it.
 *
 * `honorEnv: false` is how a caller says "I was told where to look" (`--cwd`,
 * `--last`, `--all`): inside pi the env var points at the session you are typing
 * in, so if it won, `--cwd` would silently do nothing precisely where it is typed
 * most. The env var's name is pi's own — `pi` sets it for every shell it spawns —
 * which is what makes the bare invocation the interesting case rather than an
 * ambiguity.
 *
 * Throws an `Error` carrying `exitCode` rather than exiting: 2 when the *request*
 * was wrong (a file that is not there), 1 when the answer is simply absent (no
 * sessions in that directory). A library that calls `process.exit()` cannot be used
 * by a tool that wants to try twice, and the message strings belong here because
 * they are the remedy, not decoration — the tests pin them.
 */
function pickSessionPath({ session, cwd, agentDir, honorEnv = true, env = process.env, flags = {} }) {
  if (session) {
    const p = resolve(session);
    if (!existsSync(p)) {
      throw Object.assign(new Error(`no such session file: ${p}`), { exitCode: 2 });
    }
    return p;
  }
  if (honorEnv && env.PI_SESSION_FILE && existsSync(env.PI_SESSION_FILE)) return env.PI_SESSION_FILE;
  const { dir, filterCwd, source } = resolveSessionDir({ cwd, agentDir, flags, env });
  const files = sessionFiles(dir, filterCwd);
  if (!files.length) {
    // The remedy has to name the case that produces this: a custom store whose files
    // all belong to other projects. "no session files in DIR" alone would send someone
    // to look in Finder while the directory is full.
    const why = filterCwd
      ? `no session files for ${cwd} in ${dir} (from ${source})\n(try --any-cwd to list the whole store, --cwd DIR, or --session FILE)`
      : `no session files in ${dir}\n(try --cwd DIR, --session-dir DIR, or --session FILE)`;
    throw Object.assign(new Error(why), { exitCode: 1 });
  }
  return files[0];
}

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
  // `seen` is not decoration. A file can carry a cycle — a hand-edit, a repair script,
  // a truncated line whose JSON parsed but whose parentId points back down the tree —
  // and the walk upward would then never end. Terminating with the partial path is the
  // right degradation: the entries inside the cycle reach no tip, so `pi-salvage`
  // labels them `orphan` and a human sees the anomaly instead of a hung tool. pi-ctx
  // inherits the same protection, since both tools walk here.
  const seen = new Set();
  let cur = leaf;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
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

/**
 * Import a module from an installed pi package by path relative to its `dist/`.
 *
 * Every tool in this repo reads pi's own accounting rather than re-deriving it, so this is the single
 * seam where a filesystem path becomes a module specifier — and it has to be a URL, not a path.
 * `import("C:\\Users\\…\\session-manager.js")` fails with ERR_UNSUPPORTED_ESM_URL_SCHEME, because
 * Node parses the leading `C:` as a URL *scheme*; POSIX absolute paths happen to be accepted, so a
 * suite green on Linux says nothing about this line. That is how it shipped: fixed after the first
 * Windows CI run, which is the leg that could see it.
 */
function importPi(distDir, rel) {
  return import(pathToFileURL(join(distDir, rel)).href);
}

export {
  importPi,
  PI_PACKAGE, findPiDist, readPackageVersion,
  agentDirFrom, newestRelease, sessionDirFor, resolveSessionDir, samePath, sessionCwdOf, settingsSessionDir, sessionFiles, pickSessionPath,
  loadEntries, leafTips, branchOf, headerId, realpathOr,
};
