#!/usr/bin/env node
/**
 * pi-ctx — context-usage readout for a pi session.
 *
 * WHAT IT ANSWERS
 *   "How full is my context right now, how fast is it filling, what is filling
 *   it, and how many rounds until pi decides to compact?"
 *
 *   pi itself computes this number on every round to decide whether
 *   auto-compaction fires, but it only reveals it in the footer as a bare
 *   percentage. Nothing in the PI_* environment carries tokens at all
 *   (provider, model, session id/file, reasoning level — see
 *   docs/environment-variables.md). This tool recovers the full picture from
 *   the session JSONL, which records per-round provider usage.
 *
 * WHERE THE NUMBER COMES FROM — read this before changing anything
 *   The readout must agree with pi, or it is worse than nothing: a number you
 *   cannot act on is a number you ignore. pi's own accounting lives in
 *     dist/core/compaction/compaction.js   (calculateContextTokens, estimateContextTokens,
 *                                          estimateProjectedContextTokens, shouldCompact)
 *     dist/core/session-manager.js         (buildSessionProjection: tree walk + compaction)
 *     dist/core/agent-session.js:2583-2611 (which of the three estimators applies)
 *   so this tool imports those functions rather than reimplementing them. The
 *   cascade implemented in computeUsage() mirrors agent-session.js case-for-case:
 *
 *     contextTokens =
 *       hasContextEdits                     ? estimateProjectedContextTokens(projection, branch)
 *       : last usage invalid or all-zero    ? estimateContextTokens(messages)
 *       :                                     calculateContextTokens(lastUsage)
 *
 *   `calculateContextTokens(usage)` is `usage.totalTokens ||` the sum of its
 *   components — the provider-reported size of that round's full request plus
 *   the completion it generated. Because the request carries the whole context,
 *   that is exactly "how full is the context", and prompt caching is invisible
 *   to it by design (cached or not, the tokens are in the window).
 *
 *   Consequence worth internalising: the number is the size at the *last
 *   completed round*. Anything appended since (an in-flight tool result) is not
 *   in it. pi knows this and adds a trailing estimate only in its error path;
 *   we always compute the trailing estimate and show it separately, so the
 *   readout stays pi's number while still telling you what landed after it.
 *
 * LIVE SESSIONS ARE READ-ONLY, AND THAT IS A FEATURE
 *   pi's own `loadEntriesFromFile()` repairs a file that lacks a trailing
 *   newline (appendFileSync). On a session that is being written right now
 *   that would splice pi's in-progress record in half, so a readout tool must
 *   not use it. loadEntries() here is deliberately dumb: read, split, JSON.parse,
 *   skip anything unparseable (a partial last line while a round is mid-write,
 *   or a line a crash left behind).
 *
 *   Two caveats follow from reading a file instead of living memory:
 *   - The live leaf is the last entry in file order, which is how pi infers it
 *     on load (SessionManager._buildIndex). If you navigated the tree backwards
 *     and then stopped without writing, the file's tip is not where pi's cursor
 *     is. `--branches` shows every tip so the tree is not hidden from you, and
 *     `--leaf ID` pins any entry as the tip.
 *   - A round in flight is invisible; the readout is as of the last round that
 *     finished writing, and the output says how long ago that was
 *     (`last round 16s ago`), which is also what distinguishes a pending
 *     compaction from a wedged one.
 *
 * Session selection: the bare invocation reads $PI_SESSION_FILE (the session
 * this shell belongs to); --cwd/--last/--all mean "that directory's sessions"
 * and deliberately outrank the env var, since inside pi the env var would
 * otherwise make --cwd a no-op.
 *
 * USAGE
 *   pi-ctx                          live session of the current directory
 *   pi-ctx --session FILE           a particular session .jsonl
 *   pi-ctx --last                   newest session of cwd, ignoring PI_SESSION_FILE
 *   pi-ctx --all                    one row per session of cwd
 *   pi-ctx --branches               one row per leaf tip of the session tree
 *   pi-ctx --history [N]            per-round timeline (default: last 15)
 *   pi-ctx --json                   machine-readable output
 *   pi-ctx --cwd DIR                another cwd's sessions (outranks PI_SESSION_FILE)
 *   pi-ctx --agent-dir DIR          pi config dir (default $PI_CODING_AGENT_DIR, ~/.pi/agent)
 *   pi-ctx --leaf ID                treat ID as the tree tip (branch-relative readout)
 *
 * Exit codes: 0 = readout produced, 1 = nothing to read (no session, no usage),
 * 2 = usage error (bad flag, unreadable file, pi install not found).
 */

import { readdirSync, readFileSync, existsSync, statSync, realpathSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";

// ============================================================================
// Locating the pi package
// ============================================================================
//
// We import pi's own functions, so first find its dist/. Mirrors the logic of
// the managed-install launcher (~/.pi/agent/bin/pi): install/current-version
// names the release directory. Order is most-to least authoritative:
//   1. $PI_MANAGED_INSTALL_ROOT  — set by the launcher, present in pi's shell tools
//   2. ~/.pi/agent/install/current-version
//   3. newest directory under ~/.pi/agent/install/releases/
//   4. walk up from `which pi` — the npm-global layout (no install/ tree)
// The package name is kept as a constant because a rename would mean pi's
// internals moved, and that is a hard failure this tool should name, not paper over.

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
  fail(2, `Could not find the pi package (${PI_PACKAGE}).\n`
    + `Looked in:\n${candidates.map((c) => `  ${c}`).join("\n")}\n`
    + `If pi is installed elsewhere, set PI_MANAGED_INSTALL_ROOT to its install root.`);
}

function readPackageVersion(pkgDir) {
  try {
    return JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

// ============================================================================
// Session file discovery (same encoding pi uses: cwd -> --path-with-dashes--)
// ============================================================================

function agentDirFrom(flags) {
  return flags["agent-dir"]
    ?? process.env.PI_CODING_AGENT_DIR
    ?? join(homedir(), ".pi", "agent");
}

function sessionDirFor(cwd, agentDir) {
  if (process.env.PI_CODING_AGENT_SESSION_DIR) return resolve(process.env.PI_CODING_AGENT_SESSION_DIR);
  // pi: `--${resolvePath(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
  const safe = `--${cwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;
  return join(agentDir, "sessions", safe);
}

function sessionFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs); // newest first
}

// ============================================================================
// Reading a session file (read-only, tolerant)
// ============================================================================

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

// ============================================================================
// Settings: the compaction threshold parameters
// ============================================================================
//
// pi reads compaction.reserveTokens / keepRecentTokens from settings.json, with
// an optional per-model override keyed "provider/modelId" (see
// SettingsManager.getCompactionTokenSetting). The threshold is
//     contextTokens > contextWindow - reserveTokens
// i.e. reserveTokens is the space held back for the compaction request itself,
// and it is a *lower* threshold, not extra room. Defaults: reserve 16384,
// keepRecent 20000, enabled true (core/settings-defaults.js).

const COMPACTION_DEFAULTS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };

function compactionSettings(agentDir, modelKey) {
  let settings = {};
  try {
    settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
  } catch {
    // No settings file (or a hand-edit that broke it): pi's defaults apply.
  }
  const c = settings.compaction ?? {};
  const override = modelKey ? (c.modelOverrides?.[modelKey] ?? {}) : {};
  const pick = (field) => {
    for (const v of [override[field], c[field], COMPACTION_DEFAULTS[field]]) {
      if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
    }
    return COMPACTION_DEFAULTS[field];
  };
  return {
    enabled: c.enabled ?? COMPACTION_DEFAULTS.enabled,
    reserveTokens: pick("reserveTokens"),
    keepRecentTokens: pick("keepRecentTokens"),
    overriden: modelKey ? Object.hasOwn(c.modelOverrides ?? {}, modelKey) : false,
  };
}

// ============================================================================
// The computation
// ============================================================================

/**
 * pi's contextTokens for one branch, via the same cascade agent-session.js uses.
 *
 * Returns the number plus provenance, because a readout that cannot say how it
 * got its number is not debuggable when it and pi disagree.
 */
function computeUsage(pi, entries, leafId) {
  const projection = pi.sm.buildSessionProjection(entries, leafId, undefined);
  const messages = projection.messages;
  // buildContextEntries()/buildSessionPath() default the leaf to the last entry
  // in file order; pass undefined for that, an explicit id to pin a branch.
  const branch = branchOf(entries, leafId);

  const lastUsage = pi.cp.getLastAssistantUsage(entriesOn(projection, branch));
  const direct = lastUsage ? pi.cp.calculateContextTokens(lastUsage) : 0;
  const hasContextEdits = projection.entries.some((e) => e.sourceEntry.type === "context_edit");

  let estimate;
  let source;
  if (hasContextEdits) {
    estimate = pi.cp.estimateProjectedContextTokens(projection, branch);
    source = "projection (context edits invalidate provider usage)";
  } else if (!lastUsage || direct === 0) {
    // pi's error path: persistent provider errors and all-zero-usage responses
    // carry no usable total, so estimate from message sizes.
    estimate = pi.cp.estimateContextTokens(messages);
    source = "message-size estimate (no valid provider usage on this branch)";
  } else {
    estimate = pi.cp.estimateContextTokens(messages);
    source = "provider usage of the last round";
  }

  // The trailing estimate is what landed after the usage-bearing message. For a
  // quiet session it is 0; mid-round it is the un-counted tool output.
  const trailing = estimate.trailingTokens ?? 0;
  const tokens = estimate.tokens;

  // Which round produced the usage, for display and for the staleness note.
  const usageMsg = estimate.lastUsageIndex != null ? messages[estimate.lastUsageIndex] : null;
  // Messages carry no id; find the entry that held it (identity first, timestamp
  // as a fallback for the projection paths that rebuild the message object).
  const usageEntry = usageMsg
    ? (branch.find((e) => e.type === "message" && e.message === usageMsg)
       ?? branch.find((e) => e.type === "message" && e.message?.timestamp === usageMsg.timestamp))
    : null;

  return {
    tokens,
    usageTokens: estimate.usageTokens ?? 0,
    trailing,
    direct,
    source,
    hasContextEdits,
    messages,
    projection,
    branch,
    model: projection.model,
    thinkingLevel: projection.thinkingLevel,
    usageRound: usageMsg && usageMsg.role === "assistant" ? usageMsg : null,
    usageRoundId: usageEntry?.id ?? null,
  };
}

/**
 * Entries that carry the context messages, in projection order.
 *
 * getLastAssistantUsage() walks *entries*; the projection holds one wrapper per
 * source entry, so handing it the projected entries keeps the search on the
 * active branch instead of wandering into abandoned ones.
 */
function entriesOn(projection, branch) {
  return projection?.entries?.length ? projection.entries.map((e) => e.sourceEntry) : branch;
}

// ============================================================================
// Growth: how fast is this session filling?
// ============================================================================
//
// Per-round growth = contextTokens(delta) between consecutive valid assistant
// usages on the branch. Median (not mean) because one screenshot-heavy round
// doubles a mean and tells you nothing about the next round. Compactions show up
// as a large negative delta; they are dropped from the median but the round
// count is kept honest.

function growthStats(pi, usage) {
  const series = [];
  for (const e of usage.branch) {
    if (e.type !== "message") continue;
    const m = e.message;
    if (m?.role !== "assistant") continue;
    if (m.stopReason === "aborted" || m.stopReason === "error") continue;
    const t = pi.cp.calculateContextTokens(m.usage) || 0;
    if (t > 0) series.push({ id: e.id, tokens: t, timestamp: m.timestamp, stopReason: m.stopReason });
  }
  const deltas = [];
  for (let i = 1; i < series.length; i++) {
    const d = series[i].tokens - series[i - 1].tokens;
    if (d > 0) deltas.push(d);
  }
  const recent = deltas.slice(-10);
  const median = recent.length ? medianOf(recent) : 0;
  return {
    rounds: series.length,
    medianDelta: median,
    samples: recent.length,
    headroomRounds: median > 0 ? Math.floor((usage.headroom ?? 0) / median) : null,
  };
}

function medianOf(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

// ============================================================================
// Where the context goes
// ============================================================================
//
// pi's estimateTokens() is a chars/4 heuristic (images = 4800 chars), so the
// category sum does not equal the provider-reported total — typically ~90% of
// it, since the real tokenizer is less generous on prose. That is fine for
// shares, which is what this answers: the *shape* of the context, not a second
// total. Shares are therefore normalised over the estimate sum, and labelled
// as estimates wherever they are printed.
//
// Assistant messages are split into text / thinking / tool-call arguments,
// because "thinking is 12% of my window" is actionable ("lower the reasoning
// level") in a way that "assistant is 20%" is not.

function breakdown(messages) {
  const cats = {
    system: 0, user: 0, "assistant text": 0, "assistant thinking": 0,
    "tool calls": 0, "tool results": 0, summary: 0, other: 0,
  };
  for (const m of messages) {
    if (m.role === "assistant") {
      let text = 0, thinking = 0, calls = 0;
      for (const b of m.content ?? []) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text") text += b.text?.length ?? 0;
        else if (b.type === "thinking") thinking += (b.thinking ?? b.text ?? "").length;
        else if (b.type === "toolCall" || b.type === "tool_use") {
          calls += (b.name?.length ?? 0) + safeJson(b.arguments ?? b.input).length;
        }
      }
      cats["assistant text"] += Math.ceil(text / 4);
      cats["assistant thinking"] += Math.ceil(thinking / 4);
      cats["tool calls"] += Math.ceil(calls / 4);
      continue;
    }
    if (m.role === "compactionSummary" || m.role === "branchSummary") {
      cats.summary += Math.ceil((m.summary?.length ?? 0) / 4);
      continue;
    }
    const t = estimateTokensLocal(m);
    if (m.role === "system") cats.system += t;
    else if (m.role === "user") cats.user += t;
    else if (m.role === "toolResult") cats["tool results"] += t;
    else cats.other += t;
  }
  const total = Object.values(cats).reduce((a, b) => a + b, 0);
  return { cats, total };
}

/**
 * Local copy of pi's estimateTokens for the non-assistant roles.
 *
 * Kept local rather than imported because the import surface for this tool is
 * deliberately narrow: pi's version switches on assistant message shapes that
 * we already handled above, and re-deriving the ~15 lines we need (content
 * chars / 4, images = 4800) costs less than coupling to a function whose
 * assistant branch we ignore. Divergence risk is confined to image sizing.
 */
function estimateTokensLocal(m) {
  const EST_IMAGE = 4800;
  let chars = 0;
  const content = m.content;
  if (typeof content === "string") chars = content.length;
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text") chars += b.text?.length ?? 0;
      else if (b.type === "image") chars += EST_IMAGE;
    }
  }
  if (m.role === "system") {
    // pi counts sections (preamble, tools, rules, cwd, skills…) and the JSON of
    // any tools added mid-session; that is where the system prompt's bulk lives.
    if (m.sections) for (const s of Object.values(m.sections)) if (s) chars += String(s).length;
    if (m.toolsAdded) chars += safeJson(m.toolsAdded).length;
  }
  if (m.role === "toolResult" && m.content == null) return 0;
  return Math.ceil(chars / 4);
}

function safeJson(v) {
  try { return JSON.stringify(v) ?? ""; } catch { return ""; }
}

// ============================================================================
// Helpers shared by renderers
// ============================================================================

function fail(code, msg) {
  process.stderr.write(`pi-ctx: ${msg}\n`);
  process.exit(code);
}

const fmt = (n) => (n == null ? "?" : n.toLocaleString("en-US").replace(/,/g, " "));
const pct = (n) => (n == null ? "?" : `${n.toFixed(1)}%`);

function bar(fraction, width = 30) {
  const f = Math.max(0, Math.min(1, fraction ?? 0));
  const filled = Math.round(f * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/** Like relTime() but without the trailing "ago", for "idle for …" phrasings. */
function durationSince(ms) {
  return relTime(ms).replace(/ ago$/, "");
}

function relTime(ms) {
  if (ms == null) return "?";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h ago`;
  return `${(s / 86400).toFixed(1)}d ago`;
}

/** Session id from the header record (the file name carries it too, but the
 * header is the authoritative copy and survives a rename). */
function headerId(path, entries) {
  const h = entries.find((e) => e.type === "session");
  return h?.id ?? path.split("/").pop().split("_").pop()?.replace(".jsonl", "") ?? null;
}

/** First 8 hex chars of a session/entry id — enough to name, short enough to align. */
function shortId(id) {
  return id ? String(id).slice(0, 8) + "…" : "?";
}

function clockTime(ms) {
  if (!ms) return "-";
  return new Date(ms).toISOString().slice(11, 19);
}

// ============================================================================
// Model metadata (context window, output cap)
// ============================================================================
//
// contextWindow is what the threshold is measured against, so it must be the
// number pi used, not our guess. ModelRuntime is pi's resolver: built-in table
// + models.json overrides, no network when allowModelNetwork is false. If its
// construction fails for any reason (locked credential store, odd agent dir),
// fall back to reading models.json directly — right answer for custom
// providers, which is where the interesting windows live anyway.

function contextWindowFromModelsJson(provider, modelId, agentDir) {
  const dir = agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  try {
    const cfg = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
    const m = cfg.providers?.[provider]?.models?.find((x) => x.id === modelId);
    if (m) return { contextWindow: m.contextWindow ?? null, maxTokens: m.maxTokens ?? null };
  } catch { /* no models.json, or it is not ours to read */ }
  return { contextWindow: null, maxTokens: null };
}

// The ModelRuntime instance is worth reusing across --all / --branches rows.
let _runtimePromise = null;
async function sharedRuntime(piDist, agentDir) {
  if (!_runtimePromise) {
    _runtimePromise = import(join(piDist, "core/model-runtime.js"))
      .then(({ ModelRuntime }) => ModelRuntime.create({ allowModelNetwork: false, modelsPath: join(agentDir, "models.json") }))
      .catch(() => null);
  }
  return _runtimePromise;
}

/** window/maxTokens for provider+modelId, using the shared runtime if available. */
async function modelMeta(piDist, provider, modelId, agentDir) {
  const rt = await sharedRuntime(piDist, agentDir);
  if (rt) {
    try {
      const m = rt.getModel(provider, modelId);
      if (m) return { contextWindow: m.contextWindow ?? null, maxTokens: m.maxTokens ?? null, via: "ModelRuntime" };
    } catch { /* fall through */ }
  }
  const f = contextWindowFromModelsJson(provider, modelId, agentDir);
  return { ...f, via: f.contextWindow ? "models.json" : "not found" };
}

// ============================================================================
// Status
// ============================================================================
//
// Mirrors shouldCompact(): the trigger is `tokens > window - reserve`, strict.
// NEAR is a display-only band (5% of the window below the trigger) so a long
// agentic turn gets one warning rather than going from "fine" to "compacting"
// between two glances at the footer.

function statusOf(tokens, window, settings, extra = {}) {
  if (!settings.enabled) return { label: "AUTO-COMPACTION OFF", tone: "warn",
    note: "settings.compaction.enabled is false; nothing will compact itself" };
  if (window == null) return { label: "UNKNOWN", tone: "warn", note: "model context window not found" };
  const threshold = window - settings.reserveTokens;
  if (tokens > threshold) {
    // A failed compaction appends nothing to the session file — no `compaction`
    // entry, no retry. So "over the threshold" plus "no compaction entry written
    // after the round that crossed it" is the forensic signature of a wedged
    // session (the summary ran out of output tokens: re-emitting the previous
    // summary plus the new slice plus thinking blew the 16 384 output cap).
    // Every compaction we can see predates the last round, so the pass either
    // never ran or ran and failed; if the session has also gone quiet, it is not
    // "pending", it is stuck.
    const crossed = extra.lastCompactionAt != null && extra.lastCompactionAt > extra.lastRoundAt;
    const idleMs = extra.lastRoundAt ? Date.now() - extra.lastRoundAt : 0;
    if (!crossed && idleMs > 5 * 60 * 1000) {
      return { label: "STUCK", tone: "bad",
        note: `over the threshold with no compaction entry after it, and idle for ${durationSince(extra.lastRoundAt)}`
          + " — a failed compaction appends nothing; revive it with /compact plus a size cap (e.g. ≤6k tokens)" };
    }
    return { label: "OVER THRESHOLD", tone: "bad",
      note: "pi compacts on its next check — /compact now, on your terms, with a size cap" };
  }
  if (tokens > threshold - 0.05 * window) return { label: "NEAR", tone: "warn",
    note: "hand `/compact` a size cap before the automatic pass does it for you" };
  return { label: "OK", tone: "ok", note: "" };
}

// ============================================================================
// Argument parsing
// ============================================================================

const FLAGS_WITH_VALUES = new Set(["session", "cwd", "agent-dir", "leaf", "history", "width"]);
const FLAGS_BOOL = new Set(["last", "all", "branches", "json", "help", "no-color"]);

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { rest.push(a); continue; }
    const key = a.slice(2);
    const eq = key.indexOf("=");
    if (eq !== -1) { flags[key.slice(0, eq)] = key.slice(eq + 1); continue; }
    if (FLAGS_BOOL.has(key)) { flags[key] = true; continue; }
    if (FLAGS_WITH_VALUES.has(key)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        // --history takes an optional count.
        if (key === "history") { flags.history = 15; continue; }
        fail(2, `--${key} needs a value`);
      }
      flags[key] = v;
      i++;
      continue;
    }
    fail(2, `unknown flag --${key}\nTry: pi-ctx --help`);
  }
  if (flags.history && !/^\d+$/.test(String(flags.history))) fail(2, "--history wants a number of rounds");
  if (flags.width && !/^\d+$/.test(String(flags.width))) fail(2, "--width wants a number");
  return { flags, rest };
}

const HELP = `pi-ctx — context-usage readout for a pi session

  pi-ctx                       live session of the current directory
  pi-ctx --session FILE        a particular session .jsonl
  pi-ctx --last                newest session of cwd, ignoring $PI_SESSION_FILE
  pi-ctx --all                 one row per session of this directory
  pi-ctx --branches            one row per leaf tip of the session tree
  pi-ctx --history [N]         per-round timeline (default N=15)
  pi-ctx --json                machine-readable

  --cwd DIR        resolve the session directory for another working directory
  --agent-dir DIR  pi config dir (default $PI_CODING_AGENT_DIR, ~/.pi/agent)
  --leaf ID        read the branch ending at entry ID instead of the file tip
  --width N        bar width in characters (default 30)
  --no-color       plain output

The token count is pi's own: the provider-reported size of the last completed
round, plus pi's message-size estimate for anything appended after it. The
threshold is contextWindow - compaction.reserveTokens from settings.json, the
same test pi runs to decide on auto-compaction. Read-only: safe to run against
the session you are typing in.`;

// ============================================================================
// Renderers
// ============================================================================

const COLORS = { bad: "\x1b[31m", warn: "\x1b[33m", ok: "\x1b[32m", dim: "\x1b[2m", b: "\x1b[1m", off: "\x1b[0m" };

// Color is a property of the *output stream*, not of the call site, so it lives
// in one flag set by main() and every helper consults it. Mixing raw escape
// sequences into the templates (as an earlier draft did) leaks ANSI into pipes
// and into --no-color runs, which is exactly the noise that makes a readout
// unusable in a script.
let USE_COLOR = false;
const paint = (s, tone) => (USE_COLOR && COLORS[tone] ? `${COLORS[tone]}${s}${COLORS.off}` : s);
const dim = (s) => paint(s, "dim");

function renderText(ctx, opts) {
  const { width = 30 } = opts;
  const out = [];
  const s = ctx.status;
  const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.modelId}` : "model unknown";

  out.push(`${paint(modelLabel, "b")}  thinking=${ctx.thinkingLevel ?? "off"}`
    + `  ${dim("session " + shortId(ctx.sessionId))}`);

  // The budget line: what the window is, what pi holds back, what trips it.
  if (ctx.window != null) {
    out.push(`  window ${fmt(ctx.window)}   reserve ${fmt(ctx.settings.reserveTokens)}`
      + `   threshold ${fmt(ctx.threshold)}`
      + (ctx.settings.overriden ? "  (model override)" : ""));
    out.push(`  ${paint(bar(ctx.tokens / ctx.window, width), s.tone)}  `
      + `${paint(pct(ctx.pctWindow), s.tone)} of window`
      + `   ${paint(pct(ctx.pctThreshold), s.tone)} of threshold`);
  } else {
    out.push(`  used   ${fmt(ctx.tokens)} tokens (window unknown — model not in the registry)`);
  }

  out.push(`  used ${fmt(ctx.tokens)} tokens`
    + `  ${dim(`[${ctx.source}]`)}`
    + (ctx.trailing > 0 ? `  +${fmt(ctx.trailing)} est. since that round` : ""));

  if (ctx.window != null) {
    const g = ctx.growth;
    let line;
    if (ctx.headroom < 0) {
      line = `  over the threshold by ${fmt(-ctx.headroom)} tokens`;
    } else {
      line = `  headroom ${fmt(ctx.headroom)} tokens to the threshold`;
      if (g.headroomRounds != null) {
        line += `  ≈ ${fmt(g.headroomRounds)} rounds at ${fmt(g.medianDelta)}/round (median of ${g.samples})`;
      } else line += "  (no growth samples yet)";
    }
    out.push(line);
  }

  // Where the window goes. Shares are over the chars/4 estimate, so they are a
  // shape, not a second total — stated once, here, and in --json.
  const bd = ctx.breakdown;
  if (bd.total > 0) {
    const order = ["tool results", "system", "assistant thinking", "tool calls", "assistant text", "user", "summary", "other"];
    const parts = order
      .filter((k) => bd.cats[k] > 0 && bd.cats[k] / bd.total >= 0.005)
      .map((k) => `${k} ${((bd.cats[k] / bd.total) * 100).toFixed(0)}%`);
    out.push(`  ${dim("shape (chars/4 est.):")} ${parts.join("  ")}`);
  }

  const c = ctx.compaction;
  out.push(`  rounds ${ctx.growth.rounds}`
    + `  · compactions ${c.count}`
    + (c.last ? `  · last: ${fmt(c.last.tokensBefore)} tokens before → ${fmt(Math.round((c.last.summary?.length ?? 0) / 1024 * 10) / 10)} KB summary` : "")
    + `  · last round ${relTime(ctx.lastRoundAt)}`
    + (ctx.staleModel ? `  · ${dim("usage predates a model change")}` : ""));

  out.push(`  ${paint(s.label, s.tone)}${s.note ? `  — ${s.note}` : ""}`);
  if (ctx.window != null) {
    out.push(`  ${dim(`compaction fires when used > ${fmt(ctx.threshold)} (keepRecent ${fmt(ctx.settings.keepRecentTokens)}${ctx.settings.enabled ? "" : ", disabled"})`)}`);
  }
  if (ctx.modelMeta?.maxTokens) {
    out.push(`  ${dim(`per-round output cap ${fmt(ctx.modelMeta.maxTokens)} tokens \u2014 thinking is charged against it`)}`);
  }
  if (ctx.skippedLines?.length) {
    out.push(`  ${paint(`skipped ${ctx.skippedLines.length} unparseable line(s)`, "warn")}`);
  }
  out.push(`  ${dim(`pi ${ctx.piVersion} \u00b7 as of ${clockTime(ctx.lastRoundAt)} UTC`)}`);
  return out.join("\n");
}

/**
 * The per-round timeline: one row per assistant round (plus the model/level
 * changes and compactions that explain the jumps).
 *
 * Shared by the text renderer and --json so the two cannot disagree about which
 * round was which. Round numbering counts assistant rounds on the branch,
 * including the ones excluded from the token series — a cancelled round still
 * happened, it just carries no measurement.
 */
function timeline(usage, cp, limit) {
  const events = [];
  let prev = null;
  let round = 0;
  for (const e of usage.branch) {
    if (e.type === "compaction") {
      events.push({ kind: "compaction", id: e.id, tokensBefore: e.tokensBefore, ts: Date.parse(e.timestamp) });
      prev = null;   // the reset is real; do not report a huge negative delta
      continue;
    }
    if (e.type === "model_change") { events.push({ kind: "model", id: e.id, note: `${e.provider}/${e.modelId}`, ts: Date.parse(e.timestamp) }); continue; }
    if (e.type === "thinking_level_change") { events.push({ kind: "thinking", id: e.id, note: e.thinkingLevel, ts: Date.parse(e.timestamp) }); continue; }
    if (e.type !== "message") continue;
    const m = e.message;
    if (m?.role !== "assistant") continue;
    round++;
    const t = m.usage ? cp.calculateContextTokens(m.usage) : 0;
    const delta = prev != null && t > 0 ? t - prev : null;
    events.push({
      kind: "round", id: e.id, n: round, tokens: t, delta, ts: m.timestamp,
      stop: m.stopReason ?? "-", think: m.thinkingLevel ?? "-", zero: t === 0,
    });
    if (t > 0) prev = t;
  }
  return events;
}

function renderHistory(ctx, limit) {
  const rows = [];
  rows.push(paint(`  ${"#".padStart(4)} ${"time".padEnd(8)} ${"tokens".padStart(9)} ${"delta".padStart(8)}  ${"stop".padEnd(9)} think  note`, "b"));
  const events = timeline(ctx.usage, ctx.piCp, limit);
  const visible = events.slice(-limit);
  for (const ev of visible) {
    if (ev.kind === "compaction") {
      rows.push(`  ${paint("      --compact--".padEnd(30), "warn")} ${fmt(ev.tokensBefore)} tokens before  ${dim(clockTime(ev.ts))}`);
      continue;
    }
    if (ev.kind === "model") { rows.push(`  ${paint("      --model--".padEnd(30), "dim")} ${ev.note}  ${dim(clockTime(ev.ts))}`); continue; }
    if (ev.kind === "thinking") { rows.push(`  ${paint("      --thinking--".padEnd(30), "dim")} ${ev.note}  ${dim(clockTime(ev.ts))}`); continue; }
    const dcol = ev.delta == null ? "dim" : ev.delta > 5000 ? "warn" : "ok";
    rows.push(`  ${String(ev.n).padStart(4)} ${clockTime(ev.ts).padEnd(8)} ${fmt(ev.tokens).padStart(9)} `
      + `${paint((ev.delta == null ? "-" : (ev.delta >= 0 ? "+" : "") + fmt(ev.delta)).padStart(8), dcol)}  `
      + `${String(ev.stop).padEnd(9)} ${String(ev.think).padEnd(6)}`
      + (ev.zero ? ` ${paint("zero usage", "warn")}` : "")
      + `  ${dim(ev.id)}`);
  }
  if (events.length > visible.length) rows.push(`  ${dim(`\u2026 ${events.length - visible.length} earlier event(s)`)}`);
  return rows.join("\n");
}

async function renderTable(rows, title) {
  const out = [paint(title, "b")];
  out.push(`  ${"session".padEnd(20)} ${"model".padEnd(22)} ${"used".padStart(9)} ${"%thr".padStart(6)}  ${"rounds".padStart(6)} ${"cmpt".padStart(4)}  status`);
  for (const r of rows) {
    const model = r.model ? `${r.model.provider}/${r.model.modelId}` : "?";
    out.push(`  ${String(r.label).padEnd(20)} ${model.slice(0, 22).padEnd(22)} ${fmt(r.tokens).padStart(9)} `
      + `${(r.pctThreshold == null ? "?" : r.pctThreshold.toFixed(0) + "%").padStart(6)}  `
      + `${String(r.rounds).padStart(6)} ${String(r.compactions).padStart(4)}  ${paint(r.status, r.tone)}  ${dim(r.extra ?? "")}`);
  }
  return out.join("\n");
}

// ============================================================================
// main
// ============================================================================

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  if (flags.help) { process.stdout.write(HELP + "\n"); return 0; }

  USE_COLOR = !flags["no-color"] && process.stdout.isTTY;
  const agentDir = agentDirFrom(flags);
  const cwd = resolve(flags.cwd ?? process.cwd());
  const { dist, version } = findPiDist();

  // Absolute-path imports bypass the package "exports" map, which only exposes
  // "." and "./rpc-entry". pi's internals are not a stable API, so the version
  // is printed on every readout — a number that silently drifted because pi
  // renamed a function is the one failure mode this tool must make visible.
  const pi = {
    sm: await import(join(dist, "core/session-manager.js")),
    cp: await import(join(dist, "core/compaction/compaction.js")),
  };

  // ---- pick the session file -------------------------------------------------
  // Precedence: --session > (live session of this shell, but only for the bare
  // invocation) > newest session of the target directory.
  let sessionPath = null;
  if (flags.session) {
    sessionPath = resolve(flags.session);
    if (!existsSync(sessionPath)) fail(2, `no such session file: ${sessionPath}`);
  } else if (!flags.cwd && !flags.last && !flags.all
      && process.env.PI_SESSION_FILE && existsSync(process.env.PI_SESSION_FILE)) {
    // Only the bare invocation takes the live session of this shell. An explicit
    // --cwd/--last/--all means "look at that directory's sessions", and inside
    // pi the env var points at the session you are typing in — so if it won,
    // --cwd would silently do nothing exactly where it is typed most.
    sessionPath = process.env.PI_SESSION_FILE;
  }
  if (!sessionPath) {
    const dir = sessionDirFor(cwd, agentDir);
    const files = sessionFiles(dir);
    if (!files.length) fail(1, `no session files in ${dir}\n(try --cwd DIR, or --session FILE)`);
    sessionPath = files[0];
  }
  const { entries, skipped } = loadEntries(sessionPath);
  if (!entries.length) fail(1, `${sessionPath} has no parseable entries`);

  const leafId = flags.leaf ?? undefined;
  if (flags.leaf && !entries.some((e) => e.id === flags.leaf)) {
    fail(2, `no entry ${flags.leaf} in ${sessionPath}`);
  }

  // ---- --all: one row per session of this directory --------------------------
  if (flags.all) {
    const dir = sessionDirFor(cwd, agentDir);
    const rows = [];
    for (const f of sessionFiles(dir)) {
      const { entries: es } = loadEntries(f);
      if (!es.length) continue;
      const u = computeUsage(pi, es, undefined);
      const meta = await modelMeta(dist, u.model?.provider, u.model?.modelId, agentDir);
      const settings = compactionSettings(agentDir, u.model ? `${u.model.provider}/${u.model.modelId}` : null);
      const threshold = meta.contextWindow != null ? meta.contextWindow - settings.reserveTokens : null;
      rows.push({
        label: shortId(headerId(f, es)),
        model: u.model, tokens: u.tokens, rounds: growthStats(pi, u).rounds,
        compactions: u.branch.filter((e) => e.type === "compaction").length,
        pctThreshold: threshold ? (u.tokens / threshold) * 100 : null,
        status: statusOf(u.tokens, meta.contextWindow, settings).label,
        tone: statusOf(u.tokens, meta.contextWindow, settings).tone,
        extra: relTime(lastRoundAt(u)),
      });
    }
    if (flags.json) { process.stdout.write(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); return 0; }
    process.stdout.write(await renderTable(rows, `sessions of ${cwd}`) + "\n");
    return 0;
  }

  // ---- the readout ----------------------------------------------------------
  const usage = computeUsage(pi, entries, leafId);
  if (!usage.messages.length) fail(1, `${sessionPath}: empty context (no messages on this branch)`);

  const model = usage.model ?? (process.env.PI_PROVIDER
    ? { provider: process.env.PI_PROVIDER, modelId: process.env.PI_MODEL }
    : null);
  const modelMetaResolved = await modelMeta(dist, model?.provider, model?.modelId, agentDir);
  const settings = compactionSettings(agentDir, model ? `${model.provider}/${model.modelId}` : null);
  const window = modelMetaResolved.contextWindow;
  const threshold = window != null ? window - settings.reserveTokens : null;
  const tokens = usage.tokens;
  const compactionEntries = usage.branch.filter((e) => e.type === "compaction");
  const lastRoundTs = lastRoundAt(usage);
  const lastCompactionTs = compactionEntries.length
    ? Date.parse(compactionEntries.at(-1).timestamp) : null;
  const status = statusOf(tokens, window, settings, {
    lastRoundAt: lastRoundTs, lastCompactionAt: lastCompactionTs,
  });

  // Does the usage-bearing round predate a model change? pi compares that
  // round's total against the *current* model's window; if the model changed
  // since, the comparison is apples-to-oranges and the readout should say so.
  const staleModel = !!(usage.usageRound && model &&
    (usage.usageRound.provider !== model.provider || usage.usageRound.model !== model.modelId));

  const headroom = threshold != null ? threshold - tokens : null;
  const growth = growthStats(pi, { ...usage, headroom });

  const ctx = {
    sessionPath,
    sessionName: sessionPath.split("/").pop(),
    sessionId: entries[0]?.id ?? null,
    cwd: entries[0]?.cwd ?? cwd,
    piVersion: version,
    model, modelMeta: modelMetaResolved, thinkingLevel: usage.thinkingLevel,
    window, reserve: settings.reserveTokens, threshold, settings,
    tokens, usageTokens: usage.usageTokens, trailing: usage.trailing, source: usage.source,
    pctWindow: window ? (tokens / window) * 100 : null,
    pctThreshold: threshold ? (tokens / threshold) * 100 : null,
    headroom,
    growth,
    breakdown: breakdown(usage.messages),
    compaction: { count: compactionEntries.length, last: compactionEntries.at(-1) ?? null },
    lastRoundAt: lastRoundTs,
    staleModel,
    skippedLines: skipped,
    status,
    usage,
    piCp: pi.cp,
  };

  if (flags.json) {
    const j = {
      session: ctx.sessionPath, session_id: ctx.sessionId, cwd: ctx.cwd, pi_version: ctx.piVersion,
      model: model ? `${model.provider}/${model.modelId}` : null, thinking_level: ctx.thinkingLevel,
      context_window: window, max_tokens: modelMetaResolved.maxTokens ?? null,
      reserve_tokens: settings.reserveTokens, keep_recent_tokens: settings.keepRecentTokens,
      compaction_enabled: settings.enabled, threshold,
      tokens, usage_tokens: usage.usageTokens, trailing_estimate: usage.trailing,
      source: usage.source, pct_window: ctx.pctWindow, pct_threshold: ctx.pctThreshold,
      headroom, rounds: growth.rounds, median_round_growth: growth.medianDelta,
      growth_samples: growth.samples, rounds_to_threshold: growth.headroomRounds,
      compactions: ctx.compaction.count,
      last_compaction: ctx.compaction.last
        ? { id: ctx.compaction.last.id, tokens_before: ctx.compaction.last.tokensBefore,
            summary_chars: ctx.compaction.last.summary?.length ?? 0,
            first_kept_entry_id: ctx.compaction.last.firstKeptEntryId ?? null }
        : null,
      shape_estimate: breakdown(usage.messages).cats,
      last_round_at: ctx.lastRoundAt, status: status.label,
      usage_round_id: usage.usageRoundId, model_changed_since_usage: staleModel,
      unparseable_lines: skipped.length,
    };
    // The tabular views become arrays here rather than being dropped: --json is
    // the mode a script uses, and a script asked for branches wants branches.
    if (flags.branches) {
      j.branches = [];
      for (const tip of leafTips(entries)) {
        const u = computeUsage(pi, entries, tip.id);
        const meta = await modelMeta(dist, u.model?.provider, u.model?.modelId, agentDir);
        const st = compactionSettings(agentDir, u.model ? `${u.model.provider}/${u.model.modelId}` : null);
        const th = meta.contextWindow != null ? meta.contextWindow - st.reserveTokens : null;
        j.branches.push({
          tip: tip.id, tokens: u.tokens, usage_tokens: u.usageTokens, trailing_estimate: u.trailing,
          context_window: meta.contextWindow, threshold: th,
          pct_threshold: th ? (u.tokens / th) * 100 : null,
          rounds: growthStats(pi, u).rounds,
          compactions: u.branch.filter((e2) => e2.type === "compaction").length,
          last_round_at: lastRoundAt(u),
          status: statusOf(u.tokens, meta.contextWindow, st, {
            lastRoundAt: lastRoundAt(u),
            lastCompactionAt: u.branch.filter((e2) => e2.type === "compaction").at(-1)
              ? Date.parse(u.branch.filter((e2) => e2.type === "compaction").at(-1).timestamp) : null,
          }).label,
        });
      }
    }
    if (flags.history) j.timeline = timeline(usage, pi.cp, Number(flags.history));
    process.stdout.write(JSON.stringify(j, null, 2) + "\n");
    return 0;
  }

  const out = [renderText(ctx, { width: Number(flags.width ?? 30) })];
  if (flags.branches) {
    const tips = leafTips(entries);
    const rows = [];
    for (const tip of tips) {
      const u = computeUsage(pi, entries, tip.id);
      const meta = await modelMeta(dist, u.model?.provider, u.model?.modelId, agentDir);
      const st = compactionSettings(agentDir, u.model ? `${u.model.provider}/${u.model.modelId}` : null);
      const th = meta.contextWindow != null ? meta.contextWindow - st.reserveTokens : null;
      const s = statusOf(u.tokens, meta.contextWindow, st);
      rows.push({
        label: tip.id, model: u.model, tokens: u.tokens,
        rounds: growthStats(pi, u).rounds,
        compactions: u.branch.filter((e) => e.type === "compaction").length,
        pctThreshold: th ? (u.tokens / th) * 100 : null, status: s.label, tone: s.tone,
        extra: relTime(lastRoundAt(u)),
      });
    }
    out.push("");
    out.push(await renderTable(rows, `leaf tips of this session tree (${tips.length})`));
    out.push(`  ${dim(`readout above is for tip ${leafId ?? entries.at(-1)?.id} \u2014 file order\u2019s last entry is where pi says the cursor is on resume`)}`);
  }
  if (flags.history) {
    out.push("");
    out.push(renderHistory(ctx, Number(flags.history)));
  }
  process.stdout.write(out.join("\n") + "\n");
  return 0;
}

/** Timestamp of the last completed round on the branch (for staleness). */
function lastRoundAt(usage) {
  const m = usage.usageRound;
  return m?.timestamp ?? null;
}

// ============================================================================
// Module entry point
// ============================================================================
//
// Guarded so the test suite can import the pure parts (loadEntries,
// computeUsage, statusOf, …) without running a readout. `node pi-ctx.mjs` still
// just works: import.meta.url then matches the CLI's own resolved path.
import { fileURLToPath } from "node:url";
// Compare *realpaths*. Node resolves the symlink before it sets import.meta.url,
// so the naive `import.meta.url === pathToFileURL(argv[1])` test is false when
// the tool is installed the intended way — a symlink at ~/.pi/agent/bin/pi-ctx
// pointing here — and the tool would then exit 0 having printed nothing. A
// readout that says nothing and claims success is the worst possible failure,
// so this comparison is realpath-on-both-sides and pinned by a test.
const realpathOr = (p) => { try { return realpathSync(p); } catch { return p; } };
const IS_MAIN = !!process.argv[1]
  && realpathOr(fileURLToPath(import.meta.url)) === realpathOr(process.argv[1]);
if (IS_MAIN) {
  main().then((code) => process.exit(code ?? 0)).catch((err) => {
    process.stderr.write(`pi-ctx: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}

export {
  loadEntries, leafTips, branchOf, computeUsage, growthStats, breakdown,
  compactionSettings, statusOf, sessionDirFor, agentDirFrom, findPiDist, timeline,
  contextWindowFromModelsJson, bar, fmt, pct, shortId,
};
