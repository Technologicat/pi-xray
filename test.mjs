#!/usr/bin/env node
/**
 * pi-ctx test suite — `node --test test.mjs`.
 *
 * These tests are the specification, not a safety net. Each one states a rule
 * pi-ctx inherits from pi (or a hazard it must not step in) in terms a later
 * reader can check without re-deriving pi's source. Where a rule comes straight
 * from pi we assert *agreement with pi's own function* rather than a hand-copied
 * number, so the test cannot go stale while pi moves.
 *
 * Fixtures are synthetic session JSONL in a temp dir, shaped exactly like real
 * ones (version 3 tree: id/parentId). Synthetic because the interesting cases —
 * all-zero usage on an aborted round, a compaction mid-tree, a half-written
 * final line, two branch tips — are rare in real files and impossible to line
 * up on demand.
 *
 * No dependence on the user's ~/.pi/agent: model windows come from a fixture
 * models.json passed via --agent-dir, so the suite is hermetic apart from the pi
 * *code* it deliberately mirrors.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, chmodSync, mkdirSync, existsSync, utimesSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
const CLI = join(fileURLToPath(import.meta.url), "..", "bin", "pi-ctx.mjs");
import {
  loadEntries, leafTips, branchOf, computeUsage, growthStats, breakdown,
  compactionSettings, statusOf, sessionDirFor, contextWindowFromModelsJson, bar, timeline,
} from "./bin/pi-ctx.mjs";

// ---------------------------------------------------------------------------
// pi internals under mirror (the same imports the tool uses)
// ---------------------------------------------------------------------------

// One answer to "where is pi", shared with the tools instead of duplicated. The first
// version of this line sorted the releases directory as strings, which ranks 1.9.0 above
// 1.10.0 — a second and subtly wrong answer to the very question the tools answer, sitting
// in the file whose job is to notice when they are wrong.
const { findPiDist, importPi } = await import("./lib/session.mjs");
const DIST = findPiDist().dist;
const pi = {
  sm: await importPi(DIST, "core/session-manager.js"),
  pa: await importPi(DIST, "utils/paths.js"),
  cp: await importPi(DIST, "core/compaction/compaction.js"),
};

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

// Fixture clock: recent, so that a fixture round is "just happened" and the
// STUCK heuristic (which needs a *quiet* session) keys off the structure the
// test is actually about. The STUCK test itself passes explicit old timestamps.
const T0 = Date.now() - 60_000;
const iso = (sec) => new Date(T0 + sec * 1000).toISOString();

const header = (cwd = "/tmp/fixture") =>
  ({ type: "session", version: 3, id: "sess-0001", timestamp: iso(0), cwd });

const system = (id, parentId, sections = { preamble: "You are a test assistant. ".repeat(40) }) =>
  ({ type: "message", id, parentId, timestamp: iso(1),
    message: { role: "system", content: "", sections, timestamp: T0 } });

const user = (id, parentId, text, sec = 2) =>
  ({ type: "message", id, parentId, timestamp: iso(sec),
    message: { role: "user", content: [{ type: "text", text }], timestamp: T0 + sec * 1000 } });

/**
 * An assistant round. `total` is what the provider reported as the size of that
 * round's whole context — the number the readout is built on. Components are
 * filled so totalTokens == input + output + cacheRead, as real usage records do.
 */
const asst = (id, parentId, { total, sec = 3, stop = "toolUse", thinking = "", text = "",
  provider = "testprov", model = "testmodel", level = "medium" }) =>
  ({ type: "message", id, parentId, timestamp: iso(sec),
    message: {
      role: "assistant",
      content: [
        ...(thinking ? [{ type: "thinking", thinking }] : []),
        ...(text ? [{ type: "text", text }] : []),
        { type: "toolCall", id: "call_" + id, name: "bash", arguments: { command: "true" } },
      ],
      api: "openai-completions", provider, model,
      usage: total === null ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }
        : { input: 100, output: 200, cacheRead: total - 300, cacheWrite: 0, totalTokens: total },
      stopReason: stop, thinkingLevel: level,
      timestamp: T0 + sec * 1000,
    } });

const tool = (id, parentId, text, sec = 4) =>
  ({ type: "message", id, parentId, timestamp: iso(sec),
    message: { role: "toolResult", toolCallId: "call_x", toolName: "bash",
      content: [{ type: "text", text }], isError: false, timestamp: T0 + sec * 1000 } });

const compaction = (id, parentId, { tokensBefore, summary, firstKeptEntryId, sec = 5 }) =>
  ({ type: "compaction", id, parentId, timestamp: iso(sec), tokensBefore, summary,
    firstKeptEntryId, fromHook: false, details: {} });

const modelChange = (id, parentId, provider, modelId, sec = 6) =>
  ({ type: "model_change", id, parentId, timestamp: iso(sec), provider, modelId });

const thinkingChange = (id, parentId, thinkingLevel, sec = 7) =>
  ({ type: "thinking_level_change", id, parentId, timestamp: iso(sec), thinkingLevel });

const write = (name, entries) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-test-"));
  const path = join(dir, name);
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return { dir, path };
};

const usage = (u, branchEntries) => computeUsage(pi, branchEntries, undefined);

// ---------------------------------------------------------------------------
// 1. Where the number comes from
// ---------------------------------------------------------------------------

test("the reading is the last round's provider-reported context total", () => {
  const entries = [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 10_000, sec: 3 }),
    tool("t1", "a1", "ok", 4),
    asst("a2", "t1", { total: 12_500, sec: 5 }),
  ];
  const u = usage(pi, entries);
  assert.equal(u.tokens, 12_500, "must be the newest round's total, not a sum of rounds");
  assert.equal(u.trailing, 0, "nothing followed the last round, so there is nothing to estimate");
  assert.match(u.source, /provider usage/);
  // Fidelity: this is pi's own calculateContextTokens of the same usage record.
  assert.equal(u.tokens, pi.cp.calculateContextTokens(entries.at(-1).message.usage));
});

test("an aborted round with all-zero usage does not reset the reading", () => {
  // pi's getAssistantUsage() skips stopReason "aborted"/"error" and all-zero
  // usage: a cancelled request carries no accounting information, and reading
  // its zeros as "the context is empty" is the misreading AGENTS.md warns about.
  const entries = [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 40_000, sec: 3 }),
    asst("a2", "a1", { total: null, sec: 4, stop: "aborted" }),
  ];
  const u = usage(pi, entries);
  assert.equal(u.usageTokens, 40_000, "the last *valid* usage stands as the anchor; a cancelled round is not a measurement");
  assert.equal(u.usageRoundId, "a1");
  // The cancelled round is not a measurement, but its partial content is still
  // in the next request: what streamed before Esc was persisted, and pi replays
  // it. So the reading is the anchor *plus* an estimate of that partial turn —
  // which is exactly pi's own error path (all-zero usage ⇒ estimateContextTokens).
  assert.ok(u.trailing > 0, "the aborted round's partial output counts toward the next request");
  assert.equal(u.tokens, u.usageTokens + u.trailing);
  const msgs = pi.sm.buildSessionContext(entries, undefined, undefined).messages;
  assert.equal(pi.cp.estimateContextTokens(msgs).tokens, u.tokens,
    "pi's error-path estimator and the readout agree here");
});

test("a tool result appended after the last usage is counted as a trailing estimate", () => {
  // The provider total is the size at the last *completed* round. Anything that
  // landed since is not in it, so we add pi's chars/4 estimate and say so.
  const entries = [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 10_000, sec: 3 }),
    tool("t1", "a1", "x".repeat(400), 4),
  ];
  const u = usage(pi, entries);
  assert.equal(u.usageTokens, 10_000);
  assert.equal(u.trailing, 100, "400 chars / 4 = 100 tokens by pi's heuristic");
  assert.equal(u.tokens, 10_100);
  // Fidelity: pi's estimator produces the same split.
  const msgs = pi.sm.buildSessionContext(entries, undefined, undefined).messages;
  const est = pi.cp.estimateContextTokens(msgs);
  assert.deepEqual({ tokens: est.tokens, usageTokens: est.usageTokens, trailingTokens: est.trailingTokens },
    { tokens: u.tokens, usageTokens: u.usageTokens, trailingTokens: u.trailing },
    "pi's estimator and the readout must split the number identically");
});

test("with no valid usage anywhere, the reading falls back to a message-size estimate", () => {
  const entries = [header(), system("s1", null), user("u1", "s1", "hello ".repeat(400))];
  const u = usage(pi, entries);
  assert.match(u.source, /message-size estimate/);
  assert.ok(u.tokens > 300 && u.tokens < 10_000, `expected a plausible estimate, got ${u.tokens}`);
});

// ---------------------------------------------------------------------------
// 2. Compaction
// ---------------------------------------------------------------------------

test("a compaction entry truncates the context the reading is taken over", () => {
  // buildContextEntries() keeps [compaction] + entries from firstKeptEntryId on
  // + everything after it. The reading must follow the truncation, not the raw
  // file — otherwise a session that just compacted reads as still full.
  const entries = [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 200_000, sec: 3 }),
    user("u2", "a1", "keepme", 4),
    asst("a2", "u2", { total: 210_000, sec: 5 }),
    compaction("c1", "a2", { tokensBefore: 210_000, summary: "Y".repeat(4000), firstKeptEntryId: "u2", sec: 6 }),
    asst("a3", "c1", { total: 30_000, sec: 7 }),
  ];
  const u = usage(pi, entries);
  assert.equal(u.tokens, 30_000, "post-compaction usage governs; the 210k round is out of context");
  // u1 was summarized away; only the kept tail (u2 onward) survives in context.
  assert.equal(u.messages.filter((m) => m.role === "user").length, 1);
  assert.ok(u.messages.some((m) => m.role === "compactionSummary"),
    "the checkpoint summary enters the context as a message");
  const bd = breakdown(u.messages);
  assert.ok(bd.cats.summary > 0, "the checkpoint summary itself occupies context and should show up");
});

// ---------------------------------------------------------------------------
// 3. The threshold, and what "over" means
// ---------------------------------------------------------------------------

test("the trigger is strictly greater than window - reserve", () => {
  // shouldCompact(): contextTokens > contextWindow - reserveTokens. Pinning the
  // strictness, because "≥" would report OVER one round early and the first
  // question a reader asks this tool is "so am I fine or not".
  const settings = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
  assert.equal(statusOf(200_000, 262_144, settings).label, "OK");
  assert.equal(statusOf(245_760, 262_144, settings).label, "NEAR",
    "exactly at the threshold is not yet over it — NEAR is the warning band, not the trigger");
  assert.equal(statusOf(245_761, 262_144, settings).label, "OVER THRESHOLD");
  // Fidelity: whenever pi's predicate says compact, the readout must be in a
  // compaction state, and vice versa, over a sweep across the boundary.
  const compacting = (t) => ["OVER THRESHOLD", "STUCK"].includes(statusOf(t, 262_144, settings).label);
  for (const t of [0, 100_000, 232_000, 245_759, 245_760, 245_761, 262_143]) {
    assert.equal(compacting(t), pi.cp.shouldCompact(t, 262_144, settings), `verdict differs at ${t}`);
  }
});

test("compaction.modelOverrides applies per model, and other models keep the default", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-cfg-"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({
    compaction: { reserveTokens: 20_000, modelOverrides: { "gufo/flash-next": { reserveTokens: 40_000 } } },
  }));
  assert.equal(compactionSettings(dir, "gufo/flash-next").reserveTokens, 40_000, "override wins for its model");
  assert.equal(compactionSettings(dir, "gufo/flash-next").overriden, true);
  assert.equal(compactionSettings(dir, "lmstudio/qwen").reserveTokens, 20_000, "other models get the global value");
  assert.equal(compactionSettings(dir, null).reserveTokens, 20_000, "no model → global value");
});

test("missing settings.json means pi's defaults, not a crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-nocfg-"));
  const s = compactionSettings(dir, "gufo/flash-next");
  assert.deepEqual(
    { enabled: s.enabled, reserveTokens: s.reserveTokens, keepRecentTokens: s.keepRecentTokens },
    { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 });
});

test("disabling compaction in settings is reported, not silently applied", () => {
  // shouldCompact() returns false when disabled: the trigger never fires, so a
  // "OK" at 250k tokens would be a lie. The readout must say why nothing trips.
  const s = { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 };
  const st = statusOf(250_000, 262_144, s);
  assert.equal(st.label, "AUTO-COMPACTION OFF");
  assert.equal(pi.cp.shouldCompact(250_000, 262_144, s), false);
});

test("over threshold with no later compaction entry and a quiet session is STUCK", () => {
  // A failed compaction appends nothing. So "over the threshold" + "the newest
  // compaction entry predates the round that crossed it" + "nothing has happened
  // for a while" is a wedge, not a pending pass — the failure mode AGENTS.md
  // documents (summary + thinking overflowing the 16 384 output cap).
  const settings = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
  const oldRound = Date.parse("2026-11-26T14:00:00.000Z");
  const olderCompaction = oldRound - 3600_000;
  assert.equal(statusOf(246_000, 262_144, settings, { lastRoundAt: oldRound, lastCompactionAt: olderCompaction }).label, "STUCK");
  assert.equal(statusOf(246_000, 262_144, settings, { lastRoundAt: oldRound, lastCompactionAt: oldRound + 1000 }).label, "OVER THRESHOLD",
    "a compaction after the crossing means it did compact — not stuck");
  assert.equal(statusOf(246_000, 262_144, settings, { lastRoundAt: Date.now(), lastCompactionAt: null }).label, "OVER THRESHOLD",
    "a live round that just crossed is pending, not stuck");
});

// ---------------------------------------------------------------------------
// 4. Reading a live file safely
// ---------------------------------------------------------------------------

test("a half-written final line is skipped, and the file is not modified", () => {
  // pi's own loadEntriesFromFile() repairs a missing trailing newline with
  // appendFileSync. Against a session being written right now that would splice
  // pi's in-progress record in half, so our reader is read-only by contract.
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-partial-"));
  const path = join(dir, "s.jsonl");
  const text = [header(), system("s1", null), user("u1", "s1")].map((e) => JSON.stringify(e)).join("\n")
    + "\n" + '{"type":"message","id":"a1","parentI'; // truncated mid-record
  writeFileSync(path, text);
  const before = readFileSync(path);
  const { entries, skipped } = loadEntries(path);
  assert.equal(entries.length, 3, "the complete records parse");
  assert.deepEqual(skipped, [4], "the partial line is reported, not swallowed");
  assert.deepEqual(readFileSync(path), before, "READ-ONLY: a readout tool must not touch the session file");
});

// ---------------------------------------------------------------------------
// 5. The tree
// ---------------------------------------------------------------------------

test("leafTips reports every tip; --leaf reads that branch only", () => {
  // Sessions branch in place (/undo, tree navigation), so "the" context size is
  // branch-relative. Round counts must not leak across branches.
  const entries = [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 10_000, sec: 3 }),
    // branch A
    asst("aA", "a1", { total: 11_000, sec: 10 }),
    // branch B
    asst("aB", "a1", { total: 99_000, sec: 20 }),
    asst("bB", "aB", { total: 120_000, sec: 21 }),
  ];
  const tips = leafTips(entries).map((e) => e.id);
  assert.deepEqual(tips.sort(), ["aA", "bB"], "a1 is not a tip; both children are");
  assert.equal(computeUsage(pi, entries, "aA").tokens, 11_000);
  assert.equal(computeUsage(pi, entries, "bB").tokens, 120_000);
  assert.equal(computeUsage(pi, entries, undefined).tokens, 120_000,
    "default tip is the last entry in file order — where pi says the cursor is on resume");
  assert.equal(branchOf(entries, "bB").map((e) => e.id).join(","), "s1,u1,a1,aB,bB",
    "the branch is the root..tip path, in order");
});

// ---------------------------------------------------------------------------
// 6. Growth
// ---------------------------------------------------------------------------

test("median growth ignores the compaction reset and rounds-to-threshold follows from it", () => {
  const entries = [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 10_000, sec: 3 }),
    asst("a2", "a1", { total: 11_000, sec: 4 }),   // +1000
    asst("a3", "a2", { total: 12_000, sec: 5 }),   // +1000
    compaction("c1", "a3", { tokensBefore: 12_000, summary: "s", firstKeptEntryId: "a1", sec: 6 }),
    asst("a4", "c1", { total: 5_000, sec: 7 }),    // reset: negative delta, dropped
    asst("a5", "a4", { total: 7_000, sec: 8 }),    // +2000
  ];
  const u = { ...usage(pi, entries), headroom: 10_000 };
  const g = growthStats(pi, u);
  assert.equal(g.rounds, 5, "rounds counts assistant rounds on the branch, reset included");
  assert.equal(g.medianDelta, 1000, "median of [1000, 1000, 2000]");
  assert.equal(g.headroomRounds, 10, "10 000 headroom / 1000 per round");
});

test("a fresh session has no growth samples and says so instead of dividing by zero", () => {
  const entries = [header(), system("s1", null), user("u1", "s1"), asst("a1", "u1", { total: 1_000 })];
  const g = growthStats(pi, { ...usage(pi, entries), headroom: 100 });
  assert.equal(g.rounds, 1);
  assert.equal(g.medianDelta, 0);
  assert.equal(g.headroomRounds, null, "no samples → no extrapolation");
});

// ---------------------------------------------------------------------------
// 7. Shape of the context
// ---------------------------------------------------------------------------

test("thinking is accounted separately from visible text", () => {
  // The point of splitting the assistant message: "thinking is a third of the
  // window" is actionable (lower the reasoning level); "assistant is a third" is
  // not, and this is the split pi's own footer never shows.
  const entries = [header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 20_000, thinking: "t".repeat(800), text: "v".repeat(400) })];
  const bd = breakdown(usage(pi, entries).messages);
  assert.equal(bd.cats["assistant thinking"], 200, "800 chars / 4");
  assert.equal(bd.cats["assistant text"], 100, "400 chars / 4");
});

test("the system prompt's bulk is counted from sections and added tools", () => {
  // pi's estimateTokens counts system content + every section + toolsAdded JSON.
  // The sections are where the real weight lives (AGENTS.md, tool schemas), so
  // a breakdown that read only `content` would report the system prompt as ~0.
  const entries = [header(), system("s1", null, { preamble: "a".repeat(4000), tools: "b".repeat(8000) }),
    user("u1", "s1"), asst("a1", "u1", { total: 50_000 })];
  const bd = breakdown(usage(pi, entries).messages);
  assert.equal(bd.cats.system, 3000, "(4000 + 8000) / 4");
});

// ---------------------------------------------------------------------------
// 8. Model resolution and path encoding
// ---------------------------------------------------------------------------

test("the session-directory encoding matches pi's", () => {
  // One line of encoding (cwd → --home-user-x--) and it decides which sessions
  // the tool even finds. Assert agreement with pi rather than restating the rule.
  for (const cwd of ["/home/someone/Documents/project", "/tmp", "/home/someone"]) {
    assert.equal(sessionDirFor(cwd, "/tmp/agent"),
      pi.sm.getDefaultSessionDir(cwd, "/tmp/agent"), `encoding differs for ${cwd}`);
  }
});

test("contextWindow comes from the agent dir's models.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-models-"));
  writeFileSync(join(dir, "models.json"), JSON.stringify({
    providers: { testprov: { models: [{ id: "testmodel", contextWindow: 123_456, maxTokens: 8_192 }] } },
  }));
  const m = contextWindowFromModelsJson("testprov", "testmodel", dir);
  assert.equal(m.contextWindow, 123_456);
  assert.equal(contextWindowFromModelsJson("testprov", "nope", dir).contextWindow, null);
});

test("an unknown model yields no window and an UNKNOWN status, not a division by zero", () => {
  // Older sessions name models that have since been dropped from models.json.
  const st = statusOf(50_000, null, { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 });
  assert.equal(st.label, "UNKNOWN");
});

// ---------------------------------------------------------------------------
// 9. End-to-end CLI, against a fixture agent dir
// ---------------------------------------------------------------------------

test("CLI: --json against a fixture session resolves window, threshold and status", () => {
  const agent = mkdtempSync(join(tmpdir(), "pi-ctx-agent-"));
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: { testprov: { models: [{ id: "testmodel", contextWindow: 100_000, maxTokens: 16_384 }] } },
  }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ compaction: { reserveTokens: 10_000 } }));
  const { path } = write("s.jsonl", [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 88_000, sec: 3 }),
  ]);
  const out = execFileSync(process.execPath,
    [CLI, "--session", path, "--agent-dir", agent, "--json"],
    { encoding: "utf8" });
  const j = JSON.parse(out);
  assert.equal(j.tokens, 88_000);
  assert.equal(j.context_window, 100_000);
  assert.equal(j.threshold, 90_000);
  assert.equal(j.headroom, 2_000);
  assert.equal(j.status, "NEAR", "88k of a 90k threshold is inside the 5% warning band");
  assert.equal(j.model, "testprov/testmodel");
  assert.equal(j.compactions, 0);
});

test("CLI: --json reports OVER THRESHOLD once the reading passes it", () => {
  const agent = mkdtempSync(join(tmpdir(), "pi-ctx-agent2-"));
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: { testprov: { models: [{ id: "testmodel", contextWindow: 100_000 }] } },
  }));
  const { path } = write("s.jsonl", [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 95_000 }),
  ]);
  const j = JSON.parse(execFileSync(process.execPath,
    [CLI, "--session", path, "--agent-dir", agent, "--json"], { encoding: "utf8" }));
  assert.equal(j.status, "OVER THRESHOLD");
  assert.ok(j.headroom < 0);
});

test("CLI: exit codes — 2 for a bad flag or missing file, 1 for nothing to read", () => {
  const run = (args) => {
    try {
      execFileSync(process.execPath, [CLI, ...args], { encoding: "utf8", stdio: "pipe" });
      return 0;
    } catch (e) { return e.status; }
  };
  assert.equal(run(["--nonsense"]), 2);
  assert.equal(run(["--session", "/nonexistent/x.jsonl"]), 2);
  const { path } = write("empty.jsonl", [header()]);
  assert.equal(run(["--session", path]), 1, "a session with no messages has no reading");
});

// ---------------------------------------------------------------------------
// 10. Rendering invariants
// ---------------------------------------------------------------------------

test("the bar clamps at both ends", () => {
  assert.equal(bar(0, 10), "░".repeat(10));
  assert.equal(bar(1, 10), "█".repeat(10));
  assert.equal(bar(-5, 10), "░".repeat(10), "negative headroom must not produce a negative repeat count");
  assert.equal(bar(4, 10), "█".repeat(10));
});

test("CLI: a mid-session model change is flagged, and the window is the current model's", () => {
  // pi compares the last round's provider total against the *current* model's
  // window. When the model changed since that round, the comparison is
  // apples-to-oranges — the readout keeps pi's arithmetic but says so.
  const agent = mkdtempSync(join(tmpdir(), "pi-ctx-agent3-"));
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: {
      testprov: { models: [{ id: "testmodel", contextWindow: 200_000 }] },
      other: { models: [{ id: "small", contextWindow: 50_000 }] },
    },
  }));
  const { path } = write("s.jsonl", [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 88_000, provider: "testprov", model: "testmodel" }),
    modelChange("m1", "a1", "other", "small", 9),
  ]);
  const j = JSON.parse(execFileSync(process.execPath,
    [CLI, "--session", path, "--agent-dir", agent, "--json"], { encoding: "utf8" }));
  assert.equal(j.model, "other/small", "the window shown is the model in use now");
  assert.equal(j.context_window, 50_000);
  assert.equal(j.tokens, 88_000, "but the reading is still the last round the provider measured");
  assert.equal(j.model_changed_since_usage, true);
  assert.equal(j.status, "OVER THRESHOLD");
});

test("installed on PATH, it still runs — by symlink on POSIX, by .cmd on Windows", () => {
  // The documented install differs by platform, and the failure mode each one risks is silent:
  //  - POSIX: `ln -s bin/pi-ctx.mjs ~/.pi/agent/bin/pi-ctx`. Node resolves the symlink before it
  //    sets import.meta.url, so a naive main-entry check makes the installed tool print nothing
  //    and exit 0 — silent *and* successful-looking, the worst pairing available.
  //  - Windows: an extensionless file does not execute from PATH at all, and `%~dp0` inside a
  //    copied shim points at the copy rather than the code. So `bin\` goes on PATH and
  //    `pi-ctx.cmd` launches the .mjs beside it.
  // Each branch runs the shape that platform actually installs, not the one that happens to work here.
  const agent = mkdtempSync(join(tmpdir(), "pi-ctx-agent4-"));
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: { testprov: { models: [{ id: "testmodel", contextWindow: 100_000 }] } },
  }));
  const { path } = write("s.jsonl", [header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 40_000 })]);

  let out;
  if (process.platform === "win32") {
    // The real Windows install: generate the launchers into a directory, put that directory on PATH,
    // run `pi-ctx` the way a user does. This is design (c) — the generated .cmd names the .mjs by
    // absolute path, so no `%~dp0` is involved and the test stops depending on how cmd resolves %0
    // under a PATH lookup. (It did: the static shim found itself, then looked for pi-ctx.mjs in the
    // caller's cwd, because a bare %0 expands against cwd.)
    const winbin = mkdtempSync(join(tmpdir(), "pi-xray-winbin-"));
    const installer = join(dirname(CLI), "install-windows.ps1");
    const ps = spawnSync("powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer, "-BinDir", winbin],
      { encoding: "utf8" });
    assert.equal(ps.status, 0, `installer failed:\n${ps.stderr}${ps.stdout}`);

    // Invoke it the way a Windows user does. cmd.exe's /c quoting rules are a bottomless pit — three
    // forms were tried on real runners and each failed a different way — and PowerShell is the default
    // interactive shell anyway, so this is the more realistic path as well as the parseable one: a
    // single-quoted call string, where PS treats single quotes as literal and needs no backslash
    // escaping. Node passes the string as one argument, so nothing re-quotes it.
    const call = `& '${join(winbin, "pi-ctx.cmd")}' --session '${path}' --agent-dir '${agent}'`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", call],
      { encoding: "utf8", env: { ...process.env, PATH: `${winbin};${process.env.PATH}` } });
    assert.equal(r.status, 0, `powershell exited ${r.status}:\n${r.stderr}`);
    out = r.stdout;
  } else {
    const dir = mkdtempSync(join(tmpdir(), "pi-ctx-install-"));
    const link = join(dir, "pi-ctx");
    symlinkSync(CLI, link);
    chmodSync(CLI, 0o755);
    out = execFileSync(link, ["--session", path, "--agent-dir", agent], { encoding: "utf8" });
  }
  assert.match(out, /used 40 000 tokens/, "the installed tool must produce a readout");
  assert.match(out, /40\.0% of window/);
});

test("CLI: an explicit --cwd outranks $PI_SESSION_FILE, which is this shell's session", () => {
  // Inside pi, PI_SESSION_FILE points at the session you are typing in. If it
  // won, --cwd would silently do nothing exactly where it is used most.
  // Layout must be pi's own: sessions live under <agentDir>/sessions/<cwd encoding>,
  // so the fixture dir name comes from sessionDirFor(), not from a guess.
  const agent = mkdtempSync(join(tmpdir(), "pi-ctx-agent5-"));
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: { testprov: { models: [{ id: "testmodel", contextWindow: 100_000 }] } },
  }));
  const otherCwd = mkdtempSync(join(tmpdir(), "somewhere-"));
  const sdir = sessionDirFor(otherCwd, agent);
  mkdirSync(sdir, { recursive: true });
  writeFileSync(join(sdir, "2026-12-01T00-00-00-000Z_deadbeef-0000-0000-0000-000000000000.jsonl"),
    [header(otherCwd), system("s1", null), user("u1", "s1"), asst("a1", "u1", { total: 33_000 })]
      .map((e) => JSON.stringify(e)).join("\n") + "\n");
  const decoy = write("decoy.jsonl", [header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 99_999 })]);
  const j = JSON.parse(execFileSync(process.execPath,
    [CLI, "--agent-dir", agent, "--cwd", otherCwd, "--json"],
    { encoding: "utf8", env: { ...process.env, PI_SESSION_FILE: decoy.path } }));
  assert.equal(j.tokens, 33_000, "the directory's newest session, not the live one");
  // And the bare invocation *does* prefer the live session — the other half of
  // the same rule.
  const bare = JSON.parse(execFileSync(process.execPath,
    [CLI, "--agent-dir", agent, "--session", decoy.path, "--json"],
    { encoding: "utf8", env: { ...process.env, PI_SESSION_FILE: decoy.path } }));
  assert.equal(bare.tokens, 99_999);
});

test("the timeline numbers rounds across a compaction reset and flags the zero-usage round", () => {
  // The timeline is the "what just happened" view: numbering counts every
  // assistant round (a cancelled round happened, it just carries no
  // measurement), while the delta series must not pretend the compaction reset
  // was a 200k-token *drop* in the next round's growth.
  const entries = [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 200_000, sec: 3 }),
    compaction("c1", "a1", { tokensBefore: 200_000, summary: "s", firstKeptEntryId: "u1", sec: 4 }),
    asst("a2", "c1", { total: 5_000, sec: 5 }),
    asst("a3", "a2", { total: null, sec: 6, stop: "aborted" }),
  ];
  const ev = timeline(usage(pi, entries), pi.cp, 99);
  const rounds = ev.filter((e) => e.kind === "round");
  assert.deepEqual(rounds.map((r) => r.n), [1, 2, 3]);
  assert.equal(rounds[0].delta, null, "first round has no predecessor");
  assert.equal(rounds[1].delta, null, "post-compaction round is not compared to the pre-compaction total");
  assert.equal(rounds[2].zero, true, "the aborted round is shown as zero usage, not hidden");
  assert.equal(ev.filter((e) => e.kind === "compaction").length, 1);
});

test("CLI: --branches --json reports each tip's own branch, with no leakage between them", () => {
  // Branching happens in place (/undo, tree navigation), so "the" context size
  // is branch-relative; a table that mixed the tips would be worse than none.
  const agent = mkdtempSync(join(tmpdir(), "pi-ctx-agent6-"));
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: {
      testprov: { models: [{ id: "testmodel", contextWindow: 100_000 }] },
      other: { models: [{ id: "small", contextWindow: 40_000 }] },
    },
  }));
  const { path } = write("branchy.jsonl", [
    header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 10_000 }),
    asst("aA", "a1", { total: 20_000, sec: 10 }),
    modelChange("m1", "a1", "other", "small", 11),
    asst("aB", "m1", { total: 30_000, provider: "other", model: "small", sec: 12 }),
  ]);
  const j = JSON.parse(execFileSync(process.execPath,
    [CLI, "--session", path, "--agent-dir", agent, "--branches", "--json"], { encoding: "utf8" }));
  const byTip = Object.fromEntries(j.branches.map((b) => [b.tip, b]));
  assert.deepEqual(Object.keys(byTip).sort(), ["aA", "aB"]);
  assert.equal(byTip.aA.tokens, 20_000);
  assert.equal(byTip.aB.tokens, 30_000);
  assert.equal(byTip.aA.context_window, 100_000, "branch A never took the model change");
  assert.equal(byTip.aB.context_window, 40_000, "branch B did, and its threshold follows");
  assert.equal(byTip.aB.status, "OVER THRESHOLD", "30k against a 40k window minus 16k reserve");
});

// ---------------------------------------------------------------------------
// The libraries as a surface (milestone 2 of briefs/pi-xray.md)
// ---------------------------------------------------------------------------
//
// Namespace imports on purpose: these tests are about lib/session.mjs *as the
// library the next tool will import* (pi-salvage, pi-transcript). Asserting
// through pi-ctx.mjs's re-exports would prove the CLI wires up correctly and
// leave the library's own surface untested — which is the half that has to
// outlive the CLI.

import * as libSession from "./lib/session.mjs";
import * as libContext from "./lib/context.mjs";
import * as libFormat from "./lib/format.mjs";

test("lib/session.mjs agrees with pi about the session directory, on hostile cwds", () => {
  // The encoding survives everything except the two characters pi replaces, and a
  // trailing separator is the case where a hand-rolled version is most likely to
  // produce `--…---` instead of `--…--`.
  const cases = [
    "/home/someone/Documents/project",
    "/home/someone/Documents/project/",
    "/tmp",
    "/",
    "/home/some.name/dir.with.dots",
    "/home/someone/a-b",
    "C:\\Users\\someone\\proj",
    // The three forms a human or a script actually types into --cwd, each of which
    // pi normalizes before encoding. Missing one of these does not crash anything;
    // it reads a directory that does not exist and calls the session empty.
    "~",
    "~/projects/x",
    "file:///tmp/from-a-url",
    "relative/proj",
    "/tmp/a/../b",
  ];
  // Outcomes are compared, not just strings: an input may be one neither side can use, and on
  // Windows `file:///tmp/x` is exactly that — pi's own normalizePath throws on it. Both refusing is
  // agreement; one accepting is the divergence this test exists to catch. (It is also why the tool
  // must not "handle" such a cwd gracefully: encoding it would name a directory pi never writes,
  // and a confident readout about a nonexistent place is worse than a refusal.)
  const outcome = (fn) => { try { return { ok: fn() }; } catch { return { refused: true }; } };
  for (const cwd of cases) {
    const ours = outcome(() => libSession.sessionDirFor(cwd, "/tmp/agent"));
    const theirs = outcome(() => pi.sm.getDefaultSessionDir(cwd, "/tmp/agent"));
    assert.deepEqual(ours, theirs, `encoding differs for ${JSON.stringify(cwd)}`);
  }
});

test("PI_XRAY_SESSION_DIR still means exactly this directory — and wins over pi's own knobs", () => {
  // Ours is the pointer a test or a CI job uses to say "read THIS directory, full
  // stop", so it outranks pi's three selectors and it does not filter (what is in
  // the directory is what is there). That is also why the name keeps the PI_XRAY
  // prefix: pi does not honor it, and a name claiming otherwise would be a claim
  // about who is listening. It used to be asserted that pi honors *no* session-dir
  // variable at all — see the inversion below for what changed in 1.8.0.
  const r = libSession.resolveSessionDir({
    cwd: "/home/someone/x", agentDir: "/tmp/agent",
    flags: { "session-dir": "/flagged" },
    env: { PI_CODING_AGENT_SESSION_DIR: "/from-env", PI_XRAY_SESSION_DIR: "/xray-only" },
  });
  // Compared with the same key pi uses, not against a POSIX literal: `resolve("/xray-only")` on
  // Windows is `D:\xray-only` — drive-relative, and *correct*. The assertion is about precedence
  // between the flag, pi's env var and ours; a literal that hard-codes one platform's root makes a
  // correct answer look like a failure.
  assert.ok(libSession.samePath(r.dir, "/xray-only"), `expected our override to win, got ${r.dir}`);
  assert.equal(r.filterCwd, null, "our override points at a directory, not a project inside one");
  assert.equal(r.source, "PI_XRAY_SESSION_DIR");

  // sessionDirFor() is now the pure encoding, with no env in it: one function, one
  // rule, so "what would pi write" stays answerable without a pristine environment.
  assert.equal(libSession.sessionDirFor("/home/someone/x", "/tmp/agent"),
    pi.sm.getDefaultSessionDir("/home/someone/x", "/tmp/agent"));
});

// ---------------------------------------------------------------------------
// The custom session directory (pi 1.8.0: --session-dir, PI_CODING_AGENT_SESSION_DIR,
// the `sessionDir` setting). See the note in lib/session.mjs for why this changed
// what "find the session" means.
//
// The part that matters here is the *shape*: sessions land FLAT in the chosen
// directory, so one directory can hold several projects. pi's answer is to filter
// by the cwd recorded in each file's header (sessionCwdMatches — and a file whose
// header carries no cwd does not match), and to treat a custom directory equal to
// the cwd's own default as plain default storage, i.e. no filter.
//
// This block inverts an assertion that was true when written. Under pi 1.7.0 the
// string PI_CODING_AGENT_SESSION_DIR appeared nowhere in pi's dist/, and a tool that
// honored a variable its subject does not read is worse than a tool with fewer
// features: pi keeps writing to the encoded path while the reader watches an empty
// directory and reports "no sessions" about a store full of them. On 1.8.0 the
// polarity flips — the same fidelity argument that refused the variable now demands
// it, because pi really does write elsewhere and these tools would then be reading
// the wrong place. Kept as a test rather than a comment because the next reader
// needs to know which side was argued, not just which side won.
// ---------------------------------------------------------------------------

/** A session file with a chosen cwd in its header and a chosen mtime. cwd: null omits the field. */
function sessionFileAt(dir, id, cwd, mtimeMs) {
  const header = { type: "session", version: 3, id, timestamp: new Date(mtimeMs ?? Date.now()).toISOString() };
  if (cwd !== null) header.cwd = cwd;
  const p = join(dir, `${id}.jsonl`);
  writeFileSync(p, JSON.stringify(header) + "\n");
  if (mtimeMs) utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
  return p;
}

test("pi's session-dir precedence, in pi's order: flag > env > setting > default", () => {
  const agent = join(mkdtempSync(join(tmpdir(), "pi-ctx-sessdir-")), "agent");
  const cwd = mkdtempSync(join(tmpdir(), "pi-ctx-sessdir-cwd-"));
  const flagged = join(cwd, "flagged");
  const fromEnv = join(cwd, "from-env");
  // The setting is documented as relative-to-cwd, which is the one case a naive
  // resolve() gets wrong by resolving against the process cwd instead.
  const setting = "setting-relative";
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ sessionDir: setting }));

  const all = libSession.resolveSessionDir({
    cwd, agentDir: agent,
    flags: { "session-dir": flagged },
    env: { PI_CODING_AGENT_SESSION_DIR: fromEnv },
  });
  assert.equal(all.dir, flagged);
  assert.equal(all.source, "--session-dir");

  const envWins = libSession.resolveSessionDir({
    cwd, agentDir: agent, flags: {}, env: { PI_CODING_AGENT_SESSION_DIR: fromEnv },
  });
  assert.equal(envWins.dir, fromEnv);
  assert.equal(envWins.source, "PI_CODING_AGENT_SESSION_DIR");

  const fromSetting = libSession.resolveSessionDir({ cwd, agentDir: agent, flags: {}, env: {} });
  assert.equal(fromSetting.dir, join(cwd, setting), "the setting must resolve from cwd, not from here");
  assert.equal(fromSetting.source, "settings.json");

  const none = libSession.resolveSessionDir({ cwd, agentDir: agent, flags: {}, env: {}, readSettings: false });
  assert.equal(none.dir, libSession.sessionDirFor(cwd, agent));
  assert.equal(none.custom, false);
  assert.equal(none.filterCwd, null);
});

test("a custom directory holds several projects, so the cwd inside the file decides", () => {
  const store = mkdtempSync(join(tmpdir(), "pi-ctx-custom-"));
  const cwdA = mkdtempSync(join(tmpdir(), "pi-ctx-cwdA-"));
  const cwdB = mkdtempSync(join(tmpdir(), "pi-ctx-cwdB-"));
  // A is the session we want but the OLDER file: recency alone must not win here,
  // or the readout answers about a different project than the one asked for.
  const mine = sessionFileAt(store, "mine", cwdA, 1000);
  sessionFileAt(store, "theirs", cwdB, 9000);
  sessionFileAt(store, "headerless", null, 8000);

  const r = libSession.resolveSessionDir({
    cwd: cwdA, agentDir: "/tmp/agent", flags: {}, env: { PI_CODING_AGENT_SESSION_DIR: store },
  });
  assert.equal(r.custom, true);
  assert.equal(libSession.pickSessionPath({ cwd: cwdA, agentDir: "/tmp/agent", flags: {}, env: { PI_CODING_AGENT_SESSION_DIR: store } }), mine);
  assert.deepEqual(libSession.sessionFiles(store, r.filterCwd).map((p) => basename(p)),
    ["mine.jsonl"], "a foreign cwd, or a file with no cwd, must not be offered");

  // The escape hatch, mirroring SessionManager.listAll(): look at everything in the
  // directory, which is what "--last across the store" means.
  assert.deepEqual(libSession.sessionFiles(store, null).map((p) => basename(p)),
    ["theirs.jsonl", "headerless.jsonl", "mine.jsonl"]);
  assert.equal(
    libSession.pickSessionPath({ cwd: cwdA, agentDir: "/tmp/agent", flags: { "any-cwd": true }, env: { PI_CODING_AGENT_SESSION_DIR: store } }),
    join(store, "theirs.jsonl"));
});

test("a custom directory that equals the default is default storage: no filter", () => {
  // pi's own nuance, and the reason the filter cannot be "custom dir set": pass the
  // default path explicitly and pi treats it as ordinary storage (SessionManager
  // normalizes it away with pathsEqual). A store grouped by cwd needs no per-file
  // cwd check — the directory already is the filter, and applying the other rule
  // would drop files whose header pi never required.
  const agent = join(mkdtempSync(join(tmpdir(), "pi-ctx-eqdef-")), "agent");
  const cwd = mkdtempSync(join(tmpdir(), "pi-ctx-eqdef-cwd-"));
  const def = libSession.sessionDirFor(cwd, agent);
  mkdirSync(def, { recursive: true });
  const p = sessionFileAt(def, "no-cwd-in-header", null, 1000);
  const r = libSession.resolveSessionDir({ cwd, agentDir: agent, flags: { "session-dir": def + "/" }, env: {} });
  assert.equal(r.custom, false, "the default path named explicitly is still the default");
  assert.equal(r.filterCwd, null);
  assert.equal(libSession.pickSessionPath({ cwd, agentDir: agent, flags: { "session-dir": def + "/" }, env: {} }), p);
});

test("our view of a custom directory agrees with SessionManager.list()", async () => {
  // The fidelity test, and the only one that can catch us mis-reading pi's filter:
  // pi builds the list itself, header scan and all, so this asserts the behavior and
  // not our paraphrase of it. (Linux-only assumption inherited from the rest of the
  // suite: fixture paths come from tmpdir() and are compared after resolve, with no
  // realpath on either side.)
  const store = mkdtempSync(join(tmpdir(), "pi-ctx-list-"));
  const cwdA = mkdtempSync(join(tmpdir(), "pi-ctx-listA-"));
  const cwdB = mkdtempSync(join(tmpdir(), "pi-ctx-listB-"));
  sessionFileAt(store, "a1", cwdA, 1000);
  sessionFileAt(store, "a2", cwdA, 2000);
  sessionFileAt(store, "b1", cwdB, 3000);
  sessionFileAt(store, "headerless", null, 4000);

  const infos = await pi.sm.SessionManager.list(cwdA, store);
  const theirs = infos.map((i) => i.path).sort();
  const ours = libSession.sessionFiles(store, libSession.resolveSessionDir({
    cwd: cwdA, agentDir: "/tmp/agent", flags: { "session-dir": store }, env: {},
  }).filterCwd).sort();
  assert.deepEqual(ours, theirs, "pi and pi-xray disagree about which sessions belong to a cwd");
  assert.equal(theirs.length, 2, "fixture wrong: expected a1+a2 to match, and nothing else");
});

test("path comparison agrees with pi — including the Windows case-fold", () => {
  // pi compares paths through `getPathComparisonKey`: resolve with the *platform* api, then fold case
  // on Windows, because `c:\\pi` and `C:\\pi` are one directory there. The comparison decides
  // whether a session directory counts as custom (filter by cwd) or as the default spelled out (do
  // not), so getting it wrong is a wrong listing, not a wrong error.
  //
  // Both sides read the platform at call time — pi deliberately wrote it that way "so tests can
  // simulate Windows" — so the assertion runs here on Linux for both platforms. What it CANNOT
  // simulate is path *building*: pi's getDefaultSessionDirPath uses a module-level `join` (bound to
  // the real platform) with a platform-aware `resolvePath`, so a flipped platform yields a shape no
  // Windows box would produce. The win32 encoding of `C:\\Users\\…` therefore stays unverified here,
  // and the README says so rather than implying coverage it does not have.
  const paths = [
    ["/home/u/proj", "/home/u/proj"],
    ["/home/u/proj", "/home/u/other"],
    ["/tmp/a/../b", "/tmp/b"],
    ["C:\\Pi\\Sessions", "c:\\pi\\sessions"],
    ["C:\\Pi\\Sessions", "C:\\Pi\\Other"],
  ];
  const run = (label) => {
    for (const [l, r] of paths) {
      assert.equal(libSession.samePath(l, r), pi.pa.pathsEqual(l, r),
        `${label}: disagree on ${JSON.stringify([l, r])}`);
    }
  };
  run("posix");
  const real = process.platform;
  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    run("win32");
  } finally {
    Object.defineProperty(process, "platform", { value: real, configurable: true });
  }
  assert.equal(process.platform, real, "the platform flip leaked out of the test");
  // And the fold is a fold, not an accident of these specific strings. Note what the assertion is
  // *about*: the library follows the platform, so the expected value is the platform's own property —
  // case-insensitive on Windows, sensitive here. Spelling it `false` was the third host assumption in
  // this file (after split("/") and the literal "/xray-only"): it passed on Linux and macOS by
  // assuming the machine it ran on, and failed on Windows for doing the right thing.
  const caseInsensitive = process.platform === "win32";
  assert.equal(libSession.samePath("/Pi/Sessions", "/pi/sessions"), caseInsensitive,
    "folding must follow the platform, not the shape of the strings");
  assert.equal(libSession.samePath("/Pi/Sessions", "/pi/sessions"), pi.pa.pathsEqual("/Pi/Sessions", "/pi/sessions"),
    "and it must agree with pi's own key on the host's platform");
});

test("resolving a custom directory creates nothing", () => {
  // The read-only contract extends to the new selectors: pi creates the directory on
  // write, and a reader that "just checks" leaves one behind for every path anyone
  // ever mistypes.
  const agent = join(mkdtempSync(join(tmpdir(), "pi-ctx-nocreate-")), "agent");
  const cwd = mkdtempSync(join(tmpdir(), "pi-ctx-nocreate-cwd-"));
  const missing = join(cwd, "never-made-this");
  const r = libSession.resolveSessionDir({ cwd, agentDir: agent, flags: {}, env: { PI_CODING_AGENT_SESSION_DIR: missing } });
  assert.equal(r.dir, missing);
  assert.equal(existsSync(missing), false, "resolution created a session directory");
  assert.equal(libSession.sessionFiles(missing, cwd).length, 0);
});

test("reading never creates the session directory; pi's own helper does", () => {
  // The read-only contract at its sharpest. pi owns the store, so
  // getDefaultSessionDir() creates the directory as a side effect. A second reader
  // with the same habit leaves a directory behind for every cwd anyone ever points
  // it at, and converts "there are no sessions here" into an empty directory that
  // looks like it was always there. The difference is deliberate, so it is pinned.
  const agent = join(mkdtempSync(join(tmpdir(), "pi-ctx-nomkdir-")), "agent");
  const mine = libSession.sessionDirFor("/home/someone/never-opened-this", agent);
  assert.equal(existsSync(mine), false, "the readout created a session directory");
  const piDir = pi.sm.getDefaultSessionDir("/home/someone/never-opened-this", agent);
  assert.equal(existsSync(piDir), true, "pi stopped creating it — re-read this test's premise");
});

test("sessionFiles lists .jsonl only, newest first, and nothing if the dir is absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-files-"));
  writeFileSync(join(dir, "old.jsonl"), "{}\n");
  writeFileSync(join(dir, "note.txt"), "not a session");
  writeFileSync(join(dir, "new.jsonl"), "{}\n");
  // mtime decides, so set them explicitly rather than trusting a fast loop.
  const now = Math.floor(Date.now() / 1000);
  // utimesSync, not `touch -d @epoch`: the latter is GNU coreutils, absent on Windows and different
  // on macOS, so a portable suite should not shell out to set two timestamps it can set directly.
  utimesSync(join(dir, "old.jsonl"), new Date((now - 3600) * 1000), new Date((now - 3600) * 1000));
  utimesSync(join(dir, "new.jsonl"), new Date(now * 1000), new Date(now * 1000));
  // basename(p) — spelled as a lambda, not `.map(basename)`: map hands over (value, index, array)
  // and basename's second parameter is a *suffix to strip*, so the index arrives as a number and
  // node:path throws. And basename() rather than split("/") because on Windows the separator is
  // `\`, which makes a slash-split return the whole path — a comparison that fails for a reason
  // unrelated to ordering, which is the thing under test.
  const got = libSession.sessionFiles(dir).map((p) => basename(p));
  assert.deepEqual(got, ["new.jsonl", "old.jsonl"]);
  assert.deepEqual(libSession.sessionFiles(join(dir, "nope")), []);
});

test("the seam is one-directional: no library imports the CLI, and format imports nothing", () => {
  // The split exists so the next tools can import the reader and the accounting
  // without dragging in a renderer, a color table and an argument parser. That is
  // only true while the dependency arrows point this way, so pin the arrows — a
  // future edit that reaches "just one helper" out of the CLI is exactly the drift
  // that turns three tools back into three copies.
  const here = join(fileURLToPath(import.meta.url), "..");
  const src = (f) => readFileSync(join(here, f), "utf8");
  for (const f of ["lib/session.mjs", "lib/context.mjs", "lib/format.mjs"]) {
    assert.doesNotMatch(src(f), /from\s+["'][^"']*pi-ctx\.mjs["']/, `${f} imports the CLI`);
  }
  // format is a leaf: no local imports at all (it must not learn about sessions).
  assert.doesNotMatch(src("lib/format.mjs"), /from\s+["']\.\/|from\s+["']\.\.\//,
    "lib/format.mjs is no longer a leaf");
  // And the libraries really do expose the surface the next tool needs.
  for (const n of ["findPiDist", "loadEntries", "leafTips", "branchOf", "sessionDirFor", "sessionFiles",
    "resolveSessionDir", "sessionCwdOf"]) {
    assert.equal(typeof libSession[n], "function", `lib/session.mjs missing ${n}`);
  }
  for (const n of ["computeUsage", "growthStats", "breakdown", "compactionSettings", "statusOf", "modelMeta"]) {
    assert.equal(typeof libContext[n], "function", `lib/context.mjs missing ${n}`);
  }
  assert.equal(typeof libFormat.fmt, "function");
});

// ---------------------------------------------------------------------------
// 12. pi-salvage (milestone 3 of briefs/pi-xray.md)
// ---------------------------------------------------------------------------

const SALVAGE = join(fileURLToPath(import.meta.url), "..", "bin", "pi-salvage.mjs");
// The port of recover-thinking.py used to be accepted by running the archived Python side by
// side (tools/legacy/, kept as the reference). That pin is retired deliberately: the Python is a
// historical artifact now, and once the rendering is allowed to diverge from it on purpose, byte
// equality stops being a specification and becomes a second implementation to maintain. What the
// comparison protected is asserted directly below, against the tool's own contract.

/**
 * Run a CLI and return { code, out, err } — never throwing, and always giving both
 * streams. `spawnSync` rather than `execFileSync` because the latter hands back stderr
 * only on failure, and half of what pi-salvage says worth knowing (a turn that stored
 * nothing, a dump off the live branch) goes to stderr *on a successful run*. A test
 * that cannot see stderr would assert the note is absent and pass.
 */
function runCli(file, args, opts = {}) {
  const r = spawnSync(process.execPath, [file, ...args],
    { encoding: "utf8", timeout: 15_000, ...opts });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}
/**
 * A session with the shapes recovery has to handle, plus a fork.
 *
 * The dead branch is written *before* the trunk's tail on purpose: pi infers the live
 * leaf as the last entry in file order, so the trunk (tip a2) is live and the abandoned
 * branch (tip a3) is t1 — the case the `on` column exists to distinguish. Sizes: k1's
 * thinking holds one astral character, which `len()` counts as 1 and `.length` as 2;
 * k4 streamed nothing at all, which is what an `error` round usually looks like.
 */
function salvageFixture(extra = []) {
  return write("s.jsonl", [
    header(), system("s1", null),
    user("u1", "s1", "start", 2),
    asst("a1", "u1", { total: 1000, sec: 3 }),
    user("u2", "a1", "continue", 4),
    asst("k3", "u2", { total: null, sec: 5, stop: "length", thinking: "thinking from the dead branch" }),
    asst("a3", "k3", { total: null, sec: 6, stop: "aborted", text: "a reply that never finished" }),
    asst("k1", "u2", { total: 2000, sec: 7, stop: "length", thinking: "a \u{1F914} and a plan", text: "partial reply" }),
    asst("k2", "k1", { total: null, sec: 8, stop: "aborted", text: "text only" }),
    asst("k4", "k2", { total: null, sec: 9, stop: "error" }),
    asst("a2", "k4", { total: 3000, sec: 10 }),
    ...extra,
  ]).path;
}

test("the listing's shape is the contract: header, one row per killed turn, our lines appended", () => {
  // The header and its widths are pinned literally. They are what makes the listing diffable by
  // eye and greppable by field, which is the property the legacy comparison used to guarantee —
  // it just guaranteed it by quoting a dead tool.
  const path = salvageFixture();
  const mine = runCli(SALVAGE, ["--session", path]);
  assert.equal(mine.code, 0, mine.err);
  const lines = mine.out.split("\n");
  assert.equal(lines[0], `session: ${path}`, "must name the file it read, before anything else");
  assert.match(lines[1], /^  id\s+time \(UTC\)\s+stop\s+thinking\s+text\s+on$/,
    `header drifted, which shifts every column:\n${lines[1]}`);
  // Identified by what follows the id — a UTC timestamp — rather than by id length: pi writes
  // short ids in fixtures and 8-hex ids in real sessions, and a column test that only fits one of
  // those is a test of the fixture.
  const rows = lines.filter((l) => /^  \S+\s{2,}\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\s/.test(l));
  const ids = rows.map((l) => l.trim().split(/\s+/)[0]).sort();
  assert.deepEqual(ids, ["a3", "k1", "k2", "k3", "k4"],
    "every killed turn listed — including the dead branch's — and nothing that was not killed");
  // Everything that is not the table: the `session:` line already asserted above, plus the
  // summary lines this tool adds. Anything else in that set is an unexplained change of shape.
  const notes = lines.filter((l) => l.trim() !== "" && !l.startsWith("  ") && !l.startsWith("session:"));
  assert.ok(notes.every((l) => /^\d+ killed turns?:/.test(l) || /^tips:/.test(l)),
    `unexpected lines outside the table: ${JSON.stringify(notes)}`);
});

test("a dump carries what was stored, and a turn that stored none says so", () => {
  // The five shapes the fixture holds, in the order the tool has to tell them apart: thinking and
  // text, text only, thinking on a branch that was abandoned, and an error round that streamed
  // nothing at all. The last one is the reason a dump cannot just be `stdout`: an empty document
  // with exit 0 reads as "there was nothing there" when the truth is "the round died before
  // anything landed", so the note goes to stderr and the exit stays clean.
  const path = salvageFixture();
  const dump = (id) => runCli(SALVAGE, ["--session", path, id]);

  const both = dump("k1");
  assert.equal(both.code, 0, both.err);
  assert.match(both.out, /^=== killed turn k1 \S+ stop=length ===$/m,
    "the header names the turn and why it stopped");
  assert.ok(both.out.includes("a \u{1F914} and a plan"), "thinking must be dumped");
  assert.ok(both.out.includes("partial reply"), "text must be dumped");

  const textOnly = dump("k2");
  assert.ok(textOnly.out.includes("text only"), "a text-only dump must still carry the text");
  assert.ok(!/--- thinking /.test(textOnly.out), "no thinking section when there is no thinking");

  const offBranch = dump("k3");
  assert.ok(offBranch.out.includes("thinking from the dead branch"),
    "a dump is by id, not by whichever branch happens to be live");

  const empty = dump("k4");
  assert.equal(empty.code, 0, `a turn with nothing stored is a fact, not an error: ${empty.err}`);
  assert.match(empty.err, /stored no thinking and no text/, "and it has to be *said*, on stderr");

  const missing = dump("nope1234");
  assert.notEqual(missing.code, 0, "an id that is not in the file is a wrong request");
});

test("sizes count characters, not UTF-16 code units", () => {
  // "a 🤔 and a plan" is 14 code points but 15 UTF-16 units: the gap is one, and it is exactly
  // what `.length` reports wrong. The size column is an index a reader uses to decide whether a
  // dump is worth pulling into context, so it counts what a person counts, not what a UTF-16
  // buffer holds. Checked against the fixture's own string rather than against another runtime.
  const path = salvageFixture();
  const j = runCli(SALVAGE, ["--session", path, "--json"]);
  assert.equal(j.code, 0, j.err);
  const rows = j.out.trim().split("\n").map((l) => JSON.parse(l));
  const k1 = rows.find((r) => r.id === "k1");
  assert.equal(k1.thinking, 14, "counted UTF-16 units — Array.from, not .length");
  assert.equal(k1.text, "partial reply".length);

});

test("the `on` column names the tip, and --live / --branch filter on it", () => {
  const path = salvageFixture();
  const list = runCli(SALVAGE, ["--session", path]);
  assert.equal(list.code, 0, list.err);
  const col = (line) => line.trim().split(/\s+/).pop();
  const rows = Object.fromEntries(list.out.split("\n")
    .filter((l) => /^  (k\d|a3)\s/.test(l)).map((l) => [l.trim().split(/\s+/)[0], col(l)]));
  assert.equal(rows.k1, "live", "trunk turn should read live");
  assert.equal(rows.k4, "live");
  assert.equal(rows.a3, "t1", "a turn on the abandoned branch must not read live");
  assert.equal(rows.k3, "t1");
  assert.match(list.out, /tips: t1=\S+ t2=\S+ \(live\)/, "no legend naming the tips");
  assert.match(list.out, /5 killed turns: 3 on the live branch, 2 not/);

  const live = runCli(SALVAGE, ["--session", path, "--live"]);
  assert.equal(live.code, 0, live.err);
  assert.ok(!/\ba3\s/.test(live.out) && !/\bk3\s/.test(live.out), "--live kept dead-branch turns");
  assert.equal((live.out.match(/^  k\d/gm) || []).length, 3);

  const dead = runCli(SALVAGE, ["--session", path, "--branch", "t1"]);
  assert.equal(dead.code, 0, dead.err);
  assert.equal((dead.out.match(/^  (k3|a3)/gm) || []).length, 2);
});

test("a turn that stored nothing says so on stderr and leaves the dump clean", () => {
  // k4 is an `error` round with no thinking and no text: the header is the whole dump,
  // and the interesting fact ("nothing streamed") would otherwise look like a broken
  // tool. It goes to stderr so `pi-salvage k4 > notes.txt` holds only recovered text —
  // and so stdout stays byte-identical to the Python, which has no such note.
  const path = salvageFixture();
  const r = runCli(SALVAGE, ["--session", path, "k4"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^=== killed turn k4 .* stop=error ===\n$/, `stdout was: ${JSON.stringify(r.out)}`);
  assert.doesNotMatch(r.out, /pi-salvage:/, "a note leaked into the dump");
  assert.match(r.err, /no thinking and no text/);
});

test("pi-salvage exit codes: 2 for a wrong request, 1 for nothing there", () => {
  const path = salvageFixture();
  assert.equal(runCli(SALVAGE, ["--nonsense"]).code, 2);
  assert.equal(runCli(SALVAGE, ["--session", "/nonexistent/x.jsonl"]).code, 2);
  assert.equal(runCli(SALVAGE, ["--session", path, "zzzzzz"]).code, 2, "unknown id is a usage error");
  assert.equal(runCli(SALVAGE, ["--session", path, "--branch", "t9"]).code, 2);
  // Nothing on the live branch: only the dead branch has killed turns.
  const onlyDead = write("d.jsonl", [
    header(), system("s1", null), user("u1", "s1", "go", 2),
    asst("k1", "u1", { total: null, sec: 3, stop: "length", thinking: "dead" }),
    asst("z1", "k1", { total: null, sec: 4, stop: "toolUse", text: "tip of the only branch" }),
  ]).path;
  // One tip → everything is on it → live. So --live finds the turn; the empty case needs
  // two branches, which is what the next assertion builds.
  assert.equal(runCli(SALVAGE, ["--session", onlyDead, "--live"]).code, 0);
  const noKills = write("c.jsonl", [
    header(), system("s1", null), user("u1", "s1", "go", 2),
    asst("a1", "u1", { total: 900, sec: 3 }),
  ]).path;
  assert.equal(runCli(SALVAGE, ["--session", noKills]).code, 1, "a clean session has nothing to salvage");
});

test("a parentId cycle does not hang the walker; the turns reach no tip and say so", () => {
  // Measure-zero in files pi writes, and exactly the kind of thing a repair script or a
  // hand-edit leaves behind. The old walk spun forever; now the cycle members are simply
  // not on any branch, which is what `orphan` means.
  const cyc = (id, parentId, sec) => ({
    type: "message", id, parentId, timestamp: iso(sec),
    message: { role: "assistant", content: [{ type: "thinking", thinking: `cycle ${id}` }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      stopReason: "length", timestamp: T0 + sec * 1000 },
  });
  const path = salvageFixture([cyc("c1", "c2", 11), cyc("c2", "c1", 12)]);
  const r = runCli(SALVAGE, ["--session", path]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^  c1\s+.*orphan$/m);
  assert.match(r.out, /^  c2\s+.*orphan$/m);
});

test("pi-ctx and pi-salvage read the same session — the coupling the lib extraction is for", () => {
  // Two implementations of "which session is current" is the failure the brief names as
  // the reason this is one repo. A readout describing one round set and a salvage tool
  // describing another is indistinguishable from a weird session, so the agreement is
  // pinned here rather than trusted.
  const agent = mkdtempSync(join(tmpdir(), "xray-both-"));
  const dir = libSession.sessionDirFor("/tmp/both-tools-cwd", agent);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "2026-12-03T00-00-00-000Z_sess-0001.jsonl");
  writeFileSync(file, [header("/tmp/both-tools-cwd"), system("s1", null), user("u1", "s1", "go", 2),
    asst("a1", "u1", { total: 1200, sec: 3 }),
    asst("k1", "a1", { total: null, sec: 4, stop: "length", thinking: "cut here" })]
    .map((e) => JSON.stringify(e)).join("\n") + "\n");
  const common = ["--cwd", "/tmp/both-tools-cwd", "--agent-dir", agent];
  // PI_SESSION_FILE would name *this* session and outrank the directory; a test of
  // directory selection has to take it away, exactly as --last does for a user.
  const env = { ...process.env, PI_SESSION_FILE: "/nonexistent" };
  const readout = JSON.parse(execFileSync(process.execPath, [CLI, ...common, "--json"],
    { encoding: "utf8", env }));
  const salv = runCli(SALVAGE, common);
  assert.match(salv.out, new RegExp(`session: ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
  assert.equal(readout.session, file, "the two tools picked different files");
});

// ---------------------------------------------------------------------------
// 13. pi-transcript (milestone 4 of briefs/pi-xray.md)
// ---------------------------------------------------------------------------

const TRANSCRIPT = join(fileURLToPath(import.meta.url), "..", "bin", "pi-transcript.mjs");

/**
 * A session with enough prose to force the ladder, and markers to prove what survived.
 *
 * The markers are the test: the tool's claim is that it shrinks a session without losing
 * the argument, so every prompt and every reply carries a token that must still be present
 * after degradation. Padding is what makes the budget bite — without it the ladder never
 * fires and the test would pass on a tool that dropped things.
 */
function transcriptFixture(rounds = 8, pad = 300) {
  const e = [header(), system("s1", null)];
  let parent = "s1";
  for (let i = 1; i <= rounds; i++) {
    const u = `u${i}`;
    e.push(user(u, parent, `PROMPT-${i} keep me\n${"filler ".repeat(pad)}`, 10 + i * 3));
    e.push(asst(`a${i}`, u, {
      total: 900 * i, sec: 10 + i * 3 + 1, stop: "toolUse",
      text: `REPLY-${i} keep me too\n${"prose ".repeat(pad)}`,
      thinking: `THINK-${i} private\n${"musing ".repeat(pad)}`,
    }));
    parent = `a${i}`;
  }
  return write("t.jsonl", e).path;
}

test("the budget is honored, and the document says which steps it took", () => {
  const path = transcriptFixture();
  const full = runCli(TRANSCRIPT, ["--session", path]);
  assert.equal(full.code, 0, full.err);
  // 8 000 sits above the fixture's floor and below its full size. The floor is the recent
  // tier kept whole — the last five *rounds*, prompt and its replies together, which is the
  // unit the tier is defined on. The next test pins what happens when a budget asks for less.
  const small = runCli(TRANSCRIPT, ["--session", path, "--budget", "8000"]);
  assert.equal(small.code, 0, small.err);
  assert.match(small.out, /^# fits the 8 000-token budget by: .+$/m, "no honest fit note");
  assert.ok(small.out.length < full.out.length, "degraded render is not smaller");
  // The note is the contract: the size it states must be the size of what it printed, and
  // must respect the budget it claims to fit. A tool that shrank the document and said
  // something else about how much it shrank would be worse than one that did nothing.
  const stated = Number(/render ≈ ([\d ]+) tokens/.exec(small.out)[1].replace(/\D/g, ""));
  assert.ok(stated <= 8000, `the note claims ${stated} tokens for an 8 000 budget`);
});

test("there is a floor below which the ladder will not go, and it says so", () => {
  // The floor is the recent tier kept whole: five rounds — each prompt and the replies it
  // provoked — verbatim, because a tier that cut an answer while keeping its question (or
  // the reverse) leaves a pair that misreads as a refusal.
  // Cutting into that would mean deleting the part a reader needs to know what the session
  // concluded, so the ladder stops and says OVER instead — the honest output is a note
  // naming the range options, not a document that quietly stopped being the session.
  const path = transcriptFixture();
  const r = runCli(TRANSCRIPT, ["--session", path, "--budget", "600"]);
  assert.match(r.out, /^# OVER budget: .* vs 600 even fully degraded/m);
  assert.match(r.out, /shorter range|--leaf/);
  for (let i = 1; i <= 8; i++) assert.ok(r.out.includes(`PROMPT-${i} keep me`), `prompt ${i} dropped`);
});

test("degradation truncates the argument, it never deletes it", () => {
  // The cold-reader clause of the acceptance test, mechanically: every user prompt and
  // every assistant text block must still be in the document after the ladder has run —
  // and every tool-call name. What may vanish is tool *output* and thinking.
  const path = transcriptFixture();
  const r = runCli(TRANSCRIPT, ["--session", path, "--budget", "4000"]);
  assert.equal(r.code, 0, r.err);
  for (let i = 1; i <= 8; i++) {
    assert.ok(r.out.includes(`PROMPT-${i} keep me`), `prompt ${i} lost its opening line`);
    assert.ok(r.out.includes(`REPLY-${i} keep me too`), `reply ${i} lost its opening line`);
  }
  assert.ok(r.out.includes("→ bash("), "no tool-call names survived");
  assert.match(r.out, /thinking=none/, "thinking should have been dropped by the ladder");
});

test("an explicit knob is never overridden — the document says it does not fit instead", () => {
  // The alternative is a document that looks like the session and isn't, which is the one
  // failure mode a summarising tool must not have.
  const path = transcriptFixture();
  const r = runCli(TRANSCRIPT, ["--session", path, "--thinking", "full", "--budget", "2000"]);
  assert.match(r.out, /^# OVER budget: .* vs 2 000 even fully degraded/m);
  assert.match(r.out, /--thinking kept as asked/);
  assert.match(r.out, /thinking=full\*/, "the * marker should show it was set explicitly");
});

test("payload elision keeps the identifier and sizes the body", () => {
  // write({path, content}) is the case that made the difference between a readable
  // transcript and none: the path is the fact, the content is the file.
  const e = [header(), system("s1", null), user("u1", "s1", "write it", 2), {
    type: "message", id: "a1", parentId: "u1", timestamp: iso(3),
    message: {
      role: "assistant", provider: "testprov", model: "testmodel", thinkingLevel: "off",
      usage: { input: 1, output: 1, cacheRead: 298, cacheWrite: 0, totalTokens: 300 },
      stopReason: "toolUse", timestamp: T0 + 3000,
      content: [{ type: "toolCall", id: "c1", name: "write",
        arguments: { path: "/tmp/target.md", content: "x".repeat(5000) } }],
    },
  }];
  const path = write("w.jsonl", e).path;
  const r = runCli(TRANSCRIPT, ["--session", path]);
  assert.match(r.out, /→ write\(\{"path":"\/tmp\/target\.md","content":"<5 000 chars>"\}\)/);
  const full = runCli(TRANSCRIPT, ["--session", path, "--args", "full"]);
  assert.ok(full.out.includes("x".repeat(200)), "--args full should be verbatim");
});

test("repeated identical tool calls collapse to one line with ×N", async () => {
  // Unit-level, so the ladder isn't part of the assertion: three identical calls are one
  // fact. Different arguments must NOT collapse — that would be a lie about the session.
  const call = (id, parent, sec, cmd) => ({
    type: "message", id, parentId: parent, timestamp: iso(sec),
    message: {
      role: "assistant", provider: "p", model: "m", thinkingLevel: "off",
      usage: { input: 1, output: 1, cacheRead: 298, cacheWrite: 0, totalTokens: 300 },
      stopReason: "toolUse", timestamp: T0 + sec * 1000,
      content: [{ type: "toolCall", id: id + "c", name: "bash", arguments: { command: cmd } }],
    },
  });
  const entries = [header(), system("s1", null), user("u1", "s1", "go", 2)];
  let p = "u1";
  for (const [i, cmd] of ["ls -l", "ls -l", "ls -l", "ls -la"].entries()) {
    const id = `a${i}`;
    entries.push(call(id, p, 3 + i, cmd));
    p = id;
  }
  // Built with the tool's own makeOpts, so the test cannot drift from the internal shape:
  // caps are per-tier objects and the renderer asks `opts.cap(dim, entry)` per entry.
  const { renderBranch, makeOpts, flat } = await import("./bin/pi-transcript.mjs");
  const knobs = { tools: "summary", results: flat(0), args: flat(240), thinking: flat(0),
    summaries: flat(0), user: flat(Infinity), text: flat(Infinity) };
  const opts = makeOpts(knobs, entries, new Set(), { dedup: true });
  const out = renderBranch(entries, opts, { on: null });
  const calls = out.split("\n").filter((l) => l.startsWith("  → "));
  assert.equal(calls.length, 2, `expected two distinct call lines, got:\n${calls.join("\n")}`);
  assert.ok(calls.some((l) => /×3$/.test(l)), "three identical calls should read ×3");
  assert.ok(calls.some((l) => l.includes("ls -la") && !/×/.test(l)), "a different command must stand alone");
});

test("--turns gives a range, and the document says which range it is", () => {
  const path = transcriptFixture();
  const r = runCli(TRANSCRIPT, ["--session", path, "--turns", "3"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^# range: last 3 of 8 user turns — other turns exist in the session$/m);
  assert.ok(!r.out.includes("PROMPT-1 keep me"), "the cut-off past should be gone");
  assert.ok(r.out.includes("PROMPT-8 keep me"), "the recent turns must be present");
});

test("--since filters by time; a range holding nothing is a wrong request", () => {
  const path = transcriptFixture();
  // Where the cut falls, stated in the fixture's own arithmetic: prompt i is stamped T0+(10+3i)s, so
  // prompts run T0+13s…T0+34s. T0+24s sits between prompt 4's reply (22s) and prompt 5 (25s), which
  // keeps 5–8 whichever way the boundary comparison goes — and says so in the assertions rather than
  // trusting a comment about the fixture.
  const mid = new Date(T0 + 24 * 1000).toISOString();
  const r = runCli(TRANSCRIPT, ["--session", path, "--since", mid]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^# range: since /m);
  assert.ok(!r.out.includes("PROMPT-4"), "prompt 4 precedes the cut and must be gone");
  assert.ok(r.out.includes("PROMPT-5"), "prompt 5 follows it and must be present");
  assert.ok(r.out.includes("PROMPT-8"), "and so must the rest");
  const future = runCli(TRANSCRIPT, ["--session", path, "--since", "2099-01-01"]);
  assert.equal(future.code, 2, "an empty range should be refused, not rendered as an empty document");
  assert.match(future.err, /--since 2099-01-01/);
  assert.equal(runCli(TRANSCRIPT, ["--session", path, "--since", "notadate"]).code, 2);
  assert.equal(runCli(TRANSCRIPT, ["--session", path, "--turns", "x"]).code, 2);
});

test("a large render survives the pipe (process.exit truncates stdout)", () => {
  // stdout to a pipe is asynchronous: exiting the process discards whatever is still
  // buffered, and a document truncated in the middle with exit status 0 is silent data
  // loss. The 64 KiB boundary is where Node starts buffering, so render well past it and
  // compare against the same document written to a file.
  const path = transcriptFixture(12, 4000);
  const outFile = join(tmpdir(), `pi-transcript-${Date.now()}.md`);
  const w = runCli(TRANSCRIPT, ["--session", path, "-o", outFile]);
  assert.equal(w.code, 0, w.err);
  const viaFile = readFileSync(outFile, "utf8");
  const viaPipe = runCli(TRANSCRIPT, ["--session", path]).out;
  assert.ok(viaFile.length > 64 * 1024, `fixture too small to test the pipe (${viaFile.length})`);
  assert.equal(viaPipe.length, viaFile.length, "the piped render came up short — check exit handling");
});

test("--context reports the same anchor round and token count as pi-ctx", () => {
  // The two tools must not describe different rounds as "now". This is the coupling the
  // brief calls the reason for one repo, pinned on the shared lib.
  const path = transcriptFixture();
  const t = runCli(TRANSCRIPT, ["--session", path, "--context"]);
  assert.equal(t.code, 0, t.err);
  const j = JSON.parse(execFileSync(process.execPath, [CLI, "--session", path, "--json"],
    { encoding: "utf8" }));
  const used = Number(/# used ([\d ]+) tokens/.exec(t.out)[1].replace(/\D/g, ""));
  const anchor = /anchor round ([0-9a-f-]+)/.exec(t.out)[1];
  assert.equal(used, j.tokens, "the two tools disagree about how full the context is");
  assert.equal(anchor, j.usage_round_id, "the two tools disagree about which round that reading is");
});

// ---------------------------------------------------------------------------
// 14. Tiered caps: a cap answers "how many characters", and the answer is per age tier
// ---------------------------------------------------------------------------

const { parseCap, tierOf, capText, flat: flatCap, mono } = await import("./bin/pi-transcript.mjs");

test("a bare number is the tiered form; head:N is the flat one", () => {
  // This is the semantic the user asked for: far-past reasoning at 400 chars is noise in
  // essentially every session, so tiered is the *default meaning* and flat keeps an
  // explicit spelling. Reversing these two would be a silent change of every example.
  assert.deepEqual(parseCap("thinking", "400", flatCap(0)), { recent: 400, mid: 0, far: 0 });
  assert.deepEqual(parseCap("thinking", "recent:400", flatCap(0)), { recent: 400, mid: 0, far: 0 });
  assert.deepEqual(parseCap("thinking", "head:400", flatCap(0)), { recent: 400, mid: 400, far: 400 });
  assert.deepEqual(parseCap("thinking", "full", flatCap(0)), flatCap(Infinity));
  assert.deepEqual(parseCap("thinking", "none", flatCap(0)), flatCap(0));
  // Prose has a past worth keeping, so `recent` means "N where live, a sketch past it".
  assert.deepEqual(parseCap("user", "1000", flatCap(Infinity)), { recent: 1000, mid: 800, far: 200 });
  // Arguments keep enough to say what was done to what — never zero.
  assert.deepEqual(parseCap("args", "240", flatCap(240)), { recent: 240, mid: 120, far: 60 });
});

test("a cap is monotone: older text is never longer than newer", () => {
  // The invariant that makes `recent:N` mean something without each dimension inventing a
  // tail — and the one a hand-written cap could violate silently.
  assert.deepEqual(mono([400, 800, 200]), { recent: 400, mid: 400, far: 200 });
  assert.deepEqual(parseCap("text", "300", flatCap(Infinity)), { recent: 300, mid: 300, far: 200 });
});

test("summaries are not tierable, and the refusal says why", () => {
  const r = runCli(TRANSCRIPT, ["--session", transcriptFixture(), "--summaries", "recent:200"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /not tiered/);
  // A plain number still works there, flat — the exception is about tiers, not about the grammar.
  assert.deepEqual(parseCap("summaries", "600", flatCap(1200)), flatCap(600));
});

test("the tier is a property of the round, measured from the end of the branch", async () => {
  // 25 rounds: the last five are recent, 20 back and further is far past, the middle is
  // the argument that survived. One rule for every dimension, so a round cannot be
  // "recent" for its arguments and "far" for its thinking.
  const e = [header(), system("s1", null)];
  let parent = "s1";
  for (let i = 1; i <= 25; i++) {
    const u = `u${i}`, a = `a${i}`;
    e.push(user(u, parent, `P${i}`, 10 + i));
    e.push(asst(a, u, { total: 100, sec: 10 + i + 0.5, stop: "toolUse", text: `R${i}` }));
    parent = a;
  }
  const path = write("tiers.jsonl", e).path;
  const { loadEntries } = await import("./lib/session.mjs");
  const entries = loadEntries(path).entries;
  const tier = tierOf(entries);
  assert.equal(tier("u25"), "recent");
  assert.equal(tier("a21"), "recent");     // the round, not the entry: a21 belongs to u21
  assert.equal(tier("u21"), "recent");     // 4 back is still inside the last five
  assert.equal(tier("u20"), "mid");        // 5 back is where the mid tier starts
  assert.equal(tier("u6"), "mid");         // 19 back: still mid
  assert.equal(tier("u5"), "far");         // 20 back: the far edge, inclusive
  assert.equal(tier("u1"), "far");         // 24 back
  assert.equal(tier("s1"), "far");         // outside any round: as past as this tool cares
});

/**
 * The body printed under a marker line: the kept text, and the count its `…` marker claims.
 *
 * The elided count is what the assertions read, not the kept length — the tool cuts at a
 * line boundary when one is near the limit, so the kept length is a band while the marker
 * states the exact number of characters the cap removed. Asserting the number pins the cap
 * itself rather than a property of where the fixture happens to break a line.
 */
function blockOf(out, marker) {
  const i = out.indexOf(marker);
  if (i < 0) return null;
  const rest = out.slice(i + marker.length);
  const stop = rest.search(/\n#{2,3} |\n⟪ |\n---$/m);
  const block = (stop < 0 ? rest : rest.slice(0, stop)).trimEnd();
  const m = /\n… \+([\d ]+) chars$/.exec(block);
  return { text: m ? block.slice(0, m.index) : block, elided: m ? Number(m[1].replace(/\D/g, "")) : 0 };
}

test("--user 1000 keeps recent prompts whole and sketches the far past", () => {
  // The three tiers in one render, read off the document rather than off the knobs.
  const e = [header(), system("s1", null)];
  let parent = "s1";
  for (let i = 1; i <= 25; i++) {
    const u = `u${i}`;
    // Fixed-width ids: every prompt is exactly 2 010 chars, so each tier's elided count is one
    // number rather than one per id length.
    e.push(user(u, parent, `PROMPT-${String(i).padStart(2, "0")}\n${"word ".repeat(400)}`, 10 + i));
    parent = u;
  }
  const path = write("prose-tiers.jsonl", e).path;
  const r = runCli(TRANSCRIPT, ["--session", path, "--user", "3000"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^# prose: user=3000\/800\/200/m, "header should print all three tiers");
  // 3 000 is above the prompt length, so the recent tier is whole and the other two show
  // their caps as exact elided counts: 2 011 − 800 and 2 011 − 200.
  const recent = blockOf(r.out, "PROMPT-25");
  assert.equal(recent.elided, 0, "the recent tier must not be cut at 3 000");
  assert.equal(blockOf(r.out, "PROMPT-16").elided, 1210, "mid tier should remove down to 800");
  assert.equal(blockOf(r.out, "PROMPT-02").elided, 1810, "far tier should sketch at 200");
});

test("head:N is the flat escape — the same cap everywhere, including where it says nothing", () => {
  const e = [header(), system("s1", null)];
  let parent = "s1";
  for (let i = 1; i <= 25; i++) {
    const u = `u${i}`;
    e.push(user(u, parent, `PROMPT-${String(i).padStart(2, "0")}\n${"word ".repeat(400)}`, 10 + i));
    parent = u;
  }
  const r = runCli(TRANSCRIPT, ["--session", write("flat.jsonl", e).path, "--user", "head:500"]);
  assert.match(r.out, /user=500\*/, "flat cap, marked as asked");
  // Same cap in every tier — that is the whole difference from `--user 500`, which would be
  // 500 recent and 200 far. The far prompt is the one that shows it.
  assert.equal(blockOf(r.out, "PROMPT-02").elided, 1510, "flat 500 should keep 500 far too");
  assert.equal(blockOf(r.out, "PROMPT-25").elided, 1510, "flat 500 should keep 500 recent too");
});

test("--thinking 400 keeps the reasoning where it is still live, and only there", () => {
  // The whole point of the tier for the dimension that prompted it: the draft matters in
  // the last few rounds and is noise in the settled past — with pi-salvage one command
  // away when it isn't.
  const path = transcriptFixture(8, 60);
  const r = runCli(TRANSCRIPT, ["--session", path, "--thinking", "400"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /thinking=recent:400\*/);
  assert.ok(r.out.includes("THINK-8"), "recent thinking should print");
  assert.ok(!r.out.includes("THINK-2"), "far-past thinking should not print");
  const flat = runCli(TRANSCRIPT, ["--session", path, "--thinking", "head:400"]);
  assert.ok(flat.out.includes("THINK-2") && flat.out.includes("THINK-8"), "head:400 is everywhere");
  assert.match(flat.out, /thinking=400\*/);
});

test("tool output is read once: recent rounds keep a body, the settled past keeps its size", () => {
  // The default, not a flag. A 5 KB log from two hundred rounds back is not made more
  // informative by its first 200 characters, and the summary line already says what was
  // there — so the settled past keeps `← bash [5 009 chars]` and no stump, while the last
  // five rounds still show what the tool said. The error flag lives on that line, which is
  // why the line survives a tier's zero rather than vanishing with the body.
  const e = [header(), system("s1", null)];
  let parent = "s1";
  for (let i = 1; i <= 8; i++) {
    const u = `u${i}`, a = `a${i}`, t = `t${i}`;
    e.push(user(u, parent, `ask ${i}`, 10 + i * 3));
    e.push(asst(a, u, { total: 500, sec: 10 + i * 3 + 1, text: `r${i}` }));
    e.push(tool(t, a, `RESULT-${i} ` + "z".repeat(5000), 10 + i * 3 + 2));
    parent = t;
  }
  const path = write("results.jsonl", e).path;
  const r = runCli(TRANSCRIPT, ["--session", path]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /results=recent:200/, "the default should read as a tier, not a bare number");
  assert.ok(r.out.includes("RESULT-8"), "recent rounds keep the head of the output");
  assert.ok(!r.out.includes("RESULT-1"), "the settled past should keep no body");
  assert.match(r.out, /← bash \[5 009 chars\]/, "the size marker is what survives");
  // Opting back in is the flat spelling, and it applies everywhere.
  const flat = runCli(TRANSCRIPT, ["--session", path, "--results", "head:200"]);
  assert.ok(flat.out.includes("RESULT-1") && flat.out.includes("RESULT-8"), "head:200 is everywhere");
  // And `none` is the other question: the dimension leaves the document, size markers included.
  const off = runCli(TRANSCRIPT, ["--session", path, "--results", "none"]);
  assert.ok(!off.out.includes("← bash"), "none should remove the result lines entirely");
  assert.ok(off.out.includes("→ bash("), "the calls themselves stay: they are not results");
});

// ---------------------------------------------------------------------------
// 15. `/ctx` — the extension (ext/ctx.ts)
// ---------------------------------------------------------------------------

/*
 * The extension is testable without pi because its runtime imports are only this repo's
 * libraries — the pi import is `import type`, erased by Node's type stripping, which is also
 * what keeps a second copy of pi's module graph from loading beside the one pi runs. So the
 * tests below register the command against a fake `pi`, invoke the handler against a fake
 * `ctx`, and read what would have been shown.
 *
 * Type stripping landed in Node 22.18; older runtimes skip rather than fail, since the
 * extension itself is a pi-only artifact.
 */
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
const CAN_STRIP_TYPES = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 18);

const loadCtxExt = () => import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "ext", "ctx.ts")).href);

test("/ctx shows pi's number against the threshold, with the CLI's verdict", async (t) => {
  if (!CAN_STRIP_TYPES) { t.skip("Node < 22.18 cannot import .ts"); return; }
  const { renderUsage } = await loadCtxExt();
  const { statusOf } = await import("./lib/context.mjs");
  const settings = { enabled: true, reserveTokens: 16384 };
  const r = renderUsage({ tokens: 217119, contextWindow: 262144, percent: 82.8 }, settings,
    { provider: "gufo", id: "flash-next" }, "medium");

  assert.match(r.text, /^gufo\/flash-next · thinking=medium/, "header line");
  assert.match(r.text, /217 119 tokens/, "pi's number");
  assert.match(r.text, /threshold 245 760 \(window 262 144 − reserve 16 384\)/, "the threshold, shown as derived");
  assert.match(r.text, /headroom 28 641/);
  assert.match(r.text, /88\.3% of threshold/);
  // The verdict must be the shared function's, not a paraphrase of it: same labels, same advice.
  const shared = statusOf(217119, 262144, settings, {});
  assert.ok(r.text.includes(shared.label), "status label is not statusOf's");
  assert.equal(r.level, "info");
  assert.match(r.text, /pi's own accounting/, "says where the number came from");
});

test("/ctx escalates with the same bands pi-ctx uses", async (t) => {
  if (!CAN_STRIP_TYPES) { t.skip("Node < 22.18 cannot import .ts"); return; }
  const { renderUsage } = await loadCtxExt();
  const { statusOf } = await import("./lib/context.mjs");
  const settings = { enabled: true, reserveTokens: 16384 };
  for (const tokens of [120000, 240000, 250000]) {
    const r = renderUsage({ tokens, contextWindow: 262144, percent: null }, settings, { provider: "p", id: "m" });
    const shared = statusOf(tokens, 262144, settings, {});
    assert.ok(r.text.startsWith(`${tokens}`.replace(/^(\d+)$/, (m) => m) === r.text.split(" ")[0] ? "" : "x")
      || r.text.includes(shared.label), "status label must come from statusOf");
    assert.equal(r.level, shared.tone === "ok" ? "info" : "warning", `${tokens}: level should track the tone`);
  }
  assert.ok(statusOf(240000, 262144, settings, {}).label === "NEAR", "fixture assumes the NEAR band");
});

test("an unknown context size is reported as unknown, never as zero", async (t) => {
  if (!CAN_STRIP_TYPES) { t.skip("Node < 22.18 cannot import .ts"); return; }
  const { renderUsage } = await loadCtxExt();
  // Right after a compaction pi returns tokens: null — the only usage on the branch describes
  // the pre-compaction context. A display that showed 0 here would read as a fresh session,
  // which is the worst possible thing for the readout to say at exactly the moment someone is
  // deciding whether to compact.
  const r = renderUsage({ tokens: null, contextWindow: 262144, percent: null },
    { enabled: true, reserveTokens: 16384 }, { provider: "gufo", id: "flash-next" });
  assert.equal(r.level, "warning");
  assert.match(r.text, /context size unknown/);
  assert.match(r.text, /compaction/);
  assert.ok(!/\b0 tokens\b/.test(r.text), "must not print a zero it does not know");
});

test("settingsFor takes pi's effective settings, not whatever is on disk", async (t) => {
  if (!CAN_STRIP_TYPES) { t.skip("Node < 22.18 cannot import .ts"); return; }
  const { settingsFor } = await loadCtxExt();
  assert.deepEqual(settingsFor({}), { enabled: true, reserveTokens: 16384 }, "pi's defaults");
  assert.deepEqual(settingsFor({ compaction: { reserveTokens: 48000, enabled: false } }),
    { enabled: false, reserveTokens: 48000 }, "per-model and override values pass through");
  assert.deepEqual(settingsFor({ compaction: { reserveTokens: "nope" } }),
    { enabled: true, reserveTokens: 16384 }, "a junk value falls back rather than becoming NaN");
});

test("the command registers and notifies; with no model it says so instead of dividing by zero", async (t) => {
  if (!CAN_STRIP_TYPES) { t.skip("Node < 22.18 cannot import .ts"); return; }
  const { default: register } = await loadCtxExt();
  const commands = {};
  register({ registerCommand: (name, def) => { commands[name] = def; }, getSettings: () => ({}) });
  assert.ok(commands.ctx?.description, "/ctx should be registered with a description");

  const shown = [];
  const ctx = {
    getContextUsage: () => ({ tokens: 250000, contextWindow: 262144, percent: 95 }),
    model: { provider: "gufo", id: "flash-next" }, thinkingLevel: "high",
    ui: { notify: (text, level) => shown.push({ text, level }) },
  };
  await commands.ctx.handler("", ctx);
  assert.equal(shown.length, 1, "exactly one notification");
  assert.match(shown[0].text, /OVER THRESHOLD/);
  assert.equal(shown[0].level, "warning");

  const bare = [];
  await commands.ctx.handler("", { getContextUsage: () => undefined, ui: { notify: (x, l) => bare.push({ x, l }) } });
  assert.equal(bare.length, 1);
  assert.match(bare[0].x, /no active model/);
  assert.equal(bare[0].l, "warning");
});

// ---------------------------------------------------------------------------
// --session-dir at the CLI boundary
//
// The library tests above prove `resolveSessionDir` is right; they cannot prove the
// tools call it. When the flag landed, `flags` was threaded into `pickSessionPath` in
// two of three tools and not in pi-salvage, which therefore kept reading the encoded
// default and reported that nothing was there — exactly the failure the feature exists
// to remove, with every library assertion still green. A wiring omission is invisible
// to a unit test by construction, so these run the processes.
//
// The store is deliberately a mixture: our session, and a *newer* one belonging to
// another cwd. Recency-only discovery would answer with the neighbour's 40 000 tokens,
// which is wrong in the way that goes unnoticed — a number, plausible, from the wrong
// project.
// ---------------------------------------------------------------------------

test("newest release is a version comparison, not a string comparison", () => {
  // The bug this pins arrives with pi 1.10.0: `readdirSync(...).sort().at(-1)` ranks
  // "1.9.0" above "1.10.0", so the fallback path (used when current-version is absent)
  // would import the older pi's accounting and report numbers that are merely wrong.
  const dir = mkdtempSync(join(tmpdir(), "pi-xray-releases-"));
  for (const name of ["1.7.0", "1.9.0", "1.10.0", "dev"]) mkdirSync(join(dir, name));
  assert.equal(libSession.newestRelease(dir), "1.10.0");
  // A directory of nothing but junk answers undefined rather than picking a stranger.
  const odd = mkdtempSync(join(tmpdir(), "pi-xray-releases-odd-"));
  mkdirSync(join(odd, "notes"));
  assert.equal(libSession.newestRelease(odd), undefined);
});

test("--session-dir is honored by each tool, not only by the library", () => {
  const store = mkdtempSync(join(tmpdir(), "pi-xray-store-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-xray-cwd-"));
  const writeInto = (dir, name, entries, mtimeMs) => {
    const p = join(dir, name);
    writeFileSync(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
    return p;
  };

  const mine = writeInto(store, "01aaa-target.jsonl", [
    header(cwd), system("s1", null), user("u1", "s1", "hello from the custom store", 2),
    asst("a1", "u1", { total: 9_000, sec: 3, stop: "toolUse" }),
    asst("k1", "a1", { total: null, sec: 4, stop: "length", thinking: "a thought pi cut off" }),
  ], 1_000);
  const neighbour = writeInto(store, "01bbb-other.jsonl", [
    header("/home/other/project"), system("s2", null), user("u2", "s2", "elsewhere entirely", 5),
    asst("a2", "u2", { total: 40_000, sec: 6, stop: "stopOne" }),
  ], 9_000);

  const args = ["--cwd", cwd, "--session-dir", store];

  // pi-ctx: the target session, and its number — asserted through --json so the check
  // is on the value rather than on how the bar happens to space its thousands.
  const ctx = runCli(CLI, [...args, "--json"]);
  assert.equal(ctx.code, 0, ctx.err);
  const j = JSON.parse(ctx.out);
  assert.equal(j.session, mine, "read the wrong file out of the store");
  // Not exactly 9 000: the round after the last one carrying provider usage has no
  // usage of its own, so pi's estimate of it rides on top (9 011 here). The claim this
  // test makes is "ours and not the neighbour's", so it is stated as a band rather
  // than as a number that would move with pi's estimator.
  assert.ok(j.tokens >= 9_000 && j.tokens < 10_000,
    `read the neighbour's context (${j.tokens}); ours is ~9 000 plus pi's trailing estimate`);

  // pi-transcript: our prose, and not theirs.
  const tr = runCli(TRANSCRIPT, [...args, "--budget", "4000"]);
  assert.equal(tr.code, 0, tr.err);
  assert.match(tr.out, /hello from the custom store/);
  assert.doesNotMatch(tr.out, /elsewhere entirely/);

  // pi-salvage: the tool that was missed. It has to find k1 in a foreign-looking
  // directory, which only happens if the flag reached the picker.
  const sv = runCli(SALVAGE, args);
  assert.match(sv.out, /k1/, "pi-salvage did not look in --session-dir");
  assert.match(sv.out, /length/);

  // The env var answers with no flag at all — which is what makes a bare `pi-ctx`
  // inside a `--session-dir` pi work, since pi's own flag stays in its own process.
  const viaEnv = runCli(CLI, ["--cwd", cwd, "--json"],
    { env: { ...process.env, PI_CODING_AGENT_SESSION_DIR: store } });
  assert.equal(JSON.parse(viaEnv.out).session, mine);

  // --any-cwd is the explicit "the whole store" (pi's listAll): now the neighbour is
  // simply the newest file, and the readout says so without being asked twice.
  const any = runCli(CLI, ["--session-dir", store, "--any-cwd", "--last", "--json"]);
  assert.equal(any.code, 0, any.err);
  assert.equal(JSON.parse(any.out).session, neighbour);

  // And a cwd with nothing in the store is a refusal that names the store, not a
  // silent fallthrough to whatever the encoded default happens to hold.
  const stranger = mkdtempSync(join(tmpdir(), "pi-xray-stranger-"));
  const none = runCli(CLI, ["--cwd", stranger, "--session-dir", store]);
  assert.equal(none.code, 1);
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // Windows temp paths are full of them
  assert.match(none.err, new RegExp(`no session files for ${esc(stranger)} in ${esc(store)}`));
  assert.match(none.err, /--any-cwd/);
});
