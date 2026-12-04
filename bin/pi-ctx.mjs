#!/usr/bin/env node
/**
 * pi-ctx — context-usage readout for a pi session.
 *
 * LAYOUT
 *   This file is the CLI: argument parsing, the renderers, and the only place
 *   allowed to exit the process. The parts worth reusing live beside it —
 *   `lib/session.mjs` (find pi, read the JSONL tolerantly, walk the session tree),
 *   `lib/context.mjs` (the token accounting, imported from pi itself), and
 *   `lib/format.mjs` (display primitives, a leaf). Tests import through this
 *   module's re-exports at the bottom, which is also the public surface.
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

// Kept to what the CLI itself still touches after the split: it looks for files
// and formats paths, it no longer reads a session or walks a home directory.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

// The three libraries this CLI is a thin shell over. The direction is deliberate:
// lib/ never imports this file, so the accounting and the reader can be reused by
// the other tools in this repo (pi-salvage, pi-transcript) without dragging a
// renderer, a color table, or an argument parser along with them.
import {
  findPiDist, agentDirFrom, sessionDirFor, resolveSessionDir, sessionFiles, pickSessionPath,
  loadEntries, leafTips, branchOf, headerId, realpathOr,
  importPi,
} from "../lib/session.mjs";
import {
  COMPACTION_DEFAULTS, compactionSettings, computeUsage, growthStats, breakdown,
  contextWindowFromModelsJson, modelMeta, statusOf, lastRoundAt,
} from "../lib/context.mjs";
import { fmt, pct, bar, relTime, clockTime, shortId } from "../lib/format.mjs";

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

// ============================================================================
// Session file discovery (same encoding pi uses: cwd -> --path-with-dashes--)
// ============================================================================

// ============================================================================
// Reading a session file (read-only, tolerant)
// ============================================================================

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

// ============================================================================
// The computation
// ============================================================================

// ============================================================================
// Growth: how fast is this session filling?
// ============================================================================
//
// Per-round growth = contextTokens(delta) between consecutive valid assistant
// usages on the branch. Median (not mean) because one screenshot-heavy round
// doubles a mean and tells you nothing about the next round. Compactions show up
// as a large negative delta; they are dropped from the median but the round
// count is kept honest.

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

// ============================================================================
// Exiting
// ============================================================================
//
// `fail` lives here and nowhere else. A library that ends the process cannot hand
// a decision back to a caller who might still have another candidate to try, so
// lib/session.mjs throws an Error carrying `exitCode` and this function is the one
// place that actually leaves — see the catch on the entry point below.

function fail(code, msg) {
  process.stderr.write(`pi-ctx: ${msg}\n`);
  process.exit(code);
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

// ============================================================================
// Status
// ============================================================================
//
// Mirrors shouldCompact(): the trigger is `tokens > window - reserve`, strict.
// NEAR is a display-only band (5% of the window below the trigger) so a long
// agentic turn gets one warning rather than going from "fine" to "compacting"
// between two glances at the footer.

// ============================================================================
// Argument parsing
// ============================================================================

const FLAGS_WITH_VALUES = new Set(["session", "cwd", "agent-dir", "leaf", "history", "width", "session-dir"]);
const FLAGS_BOOL = new Set(["last", "all", "branches", "json", "help", "no-color", "any-cwd"]);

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
  --session-dir DIR  custom session store (pi 1.8.0's --session-dir, which pi keeps
                     to itself — env $PI_CODING_AGENT_SESSION_DIR or the sessionDir
                     setting are visible to us without it; this flag is for when
                     neither is set)
  --any-cwd        in a custom store, list every project's files, not only this cwd's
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
    sm: await importPi(dist, "core/session-manager.js"),
    cp: await importPi(dist, "core/compaction/compaction.js"),
  };

  // ---- pick the session file -------------------------------------------------
  // The rule lives in lib/session.mjs now, because pi-salvage needs the same answer:
  // a readout and a salvage tool describing different round sets is the one internal
  // disagreement a forensics suite cannot afford. See pickSessionPath for the
  // precedence, and for why `honorEnv` goes off the moment the caller says where to
  // look (--cwd/--last/--all mean "that directory's sessions", while inside pi the
  // env var names the session you are typing in).
  const sessionPath = pickSessionPath({
    session: flags.session, cwd, agentDir, flags,
    honorEnv: !flags.cwd && !flags.last && !flags.all && !flags["session-dir"] && !flags["any-cwd"],
  });

  const { entries, skipped } = loadEntries(sessionPath);
  if (!entries.length) fail(1, `${sessionPath} has no parseable entries`);

  const leafId = flags.leaf ?? undefined;
  if (flags.leaf && !entries.some((e) => e.id === flags.leaf)) {
    fail(2, `no entry ${flags.leaf} in ${sessionPath}`);
  }

  // ---- --all: one row per session of this directory --------------------------
  if (flags.all) {
    const { dir, filterCwd } = resolveSessionDir({ cwd, agentDir, flags });
    const rows = [];
    for (const f of sessionFiles(dir, filterCwd)) {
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

// ============================================================================
// Module entry point
// ============================================================================
//
// Guarded so the test suite can import the pure parts (loadEntries,
// computeUsage, statusOf, …) without running a readout. `node bin/pi-ctx.mjs` still
// just works: import.meta.url then matches the CLI's own resolved path.
import { fileURLToPath } from "node:url";
const IS_MAIN = !!process.argv[1]
  && realpathOr(fileURLToPath(import.meta.url)) === realpathOr(process.argv[1]);
if (IS_MAIN) {
  main().then((code) => process.exit(code ?? 0)).catch((err) => {
    // A library error with a chosen exit code (pi-not-found, say) is a diagnosed
    // condition: print its message, not its stack — the stack names no file the
    // user can open, and burying the remedy under it is how a clean failure turns
    // into a support question. Anything else is our bug, and gets the stack.
    if (err?.exitCode) {
      process.stderr.write(`pi-ctx: ${err.message}\n`);
      process.exit(err.exitCode);
    }
    process.stderr.write(`pi-ctx: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}

// ============================================================================
// Public surface
// ============================================================================
//
// The names this tool has always exported, in the same shape, now re-exported from
// wherever they live. Tests import through here rather than reaching into lib/ so
// that a move between modules is a refactor and not a breaking change — which is
// the whole point of having a surface at all.
export {
  // reading and discovery
  loadEntries, leafTips, branchOf, sessionDirFor, resolveSessionDir, pickSessionPath,
  agentDirFrom, findPiDist, headerId,
  // the accounting
  computeUsage, growthStats, breakdown, compactionSettings, statusOf,
  contextWindowFromModelsJson, lastRoundAt, COMPACTION_DEFAULTS,
  // display
  timeline, bar, fmt, pct, shortId,
};

