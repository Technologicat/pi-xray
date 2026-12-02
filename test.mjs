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
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, chmodSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const CLI = join(fileURLToPath(import.meta.url), "..", "bin", "pi-ctx.mjs");
import {
  loadEntries, leafTips, branchOf, computeUsage, growthStats, breakdown,
  compactionSettings, statusOf, sessionDirFor, contextWindowFromModelsJson, bar, timeline,
} from "./bin/pi-ctx.mjs";

// ---------------------------------------------------------------------------
// pi internals under mirror (the same imports the tool uses)
// ---------------------------------------------------------------------------

import { readdirSync } from "node:fs";
const RELEASES = join(process.env.HOME, ".pi/agent/install/releases");
const DIST = join(RELEASES, readdirSync(RELEASES).sort().at(-1),
  "node_modules/@earendil-works/pi-coding-agent/dist");
const pi = {
  sm: await import(join(DIST, "core/session-manager.js")),
  cp: await import(join(DIST, "core/compaction/compaction.js")),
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

test("installed as a symlink on PATH, it still runs (and does not exit silently)", () => {
  // The documented install is `ln -s bin/pi-ctx.mjs ~/.pi/agent/bin/pi-ctx`. Node
  // resolves that symlink before setting import.meta.url, so a naive main-entry
  // check makes the installed tool print nothing and exit 0. That failure is
  // silent *and* successful-looking, which is the worst pairing available, so it
  // gets a test of the real install shape: exec the symlink, expect a readout.
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-install-"));
  const link = join(dir, "pi-ctx");
  symlinkSync(CLI, link);
  chmodSync(CLI, 0o755);
  const agent = mkdtempSync(join(tmpdir(), "pi-ctx-agent4-"));
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: { testprov: { models: [{ id: "testmodel", contextWindow: 100_000 }] } },
  }));
  const { path } = write("s.jsonl", [header(), system("s1", null), user("u1", "s1"),
    asst("a1", "u1", { total: 40_000 })]);
  const out = execFileSync(link, ["--session", path, "--agent-dir", agent], { encoding: "utf8" });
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
  for (const cwd of cases) {
    assert.equal(
      libSession.sessionDirFor(cwd, "/tmp/agent"),
      pi.sm.getDefaultSessionDir(cwd, "/tmp/agent"),
      `encoding differs for ${JSON.stringify(cwd)}`,
    );
  }
});

test("PI_XRAY_SESSION_DIR is ours, not pi's — and the prefix is the whole point", () => {
  // pi 1.7.0 defines no session-directory variable at all (its dist/ contains no such
  // string; PI_CODING_AGENT_DIR is the agent dir, not the session dir). The earlier
  // name here implied a precedence pi does not implement, and the failure mode of
  // that is the nasty kind: pi keeps writing to the encoded path while this tool
  // reads elsewhere, and the readout says "no sessions" about a directory full of
  // them. Both halves asserted, so a rename back to a pi-shaped name fails here.
  const prev = process.env.PI_XRAY_SESSION_DIR;
  process.env.PI_XRAY_SESSION_DIR = "/tmp/somewhere-else";
  try {
    assert.equal(libSession.sessionDirFor("/home/someone/x", "/tmp/agent"), "/tmp/somewhere-else");
    assert.notEqual(libSession.sessionDirFor("/home/someone/x", "/tmp/agent"),
      pi.sm.getDefaultSessionDir("/home/someone/x", "/tmp/agent"),
      "pi honors a variable it does not define — or ours stopped being ours");
  } finally {
    if (prev === undefined) delete process.env.PI_XRAY_SESSION_DIR;
    else process.env.PI_XRAY_SESSION_DIR = prev;
  }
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
  execFileSync("touch", ["-d", `@${now - 3600}`, join(dir, "old.jsonl")]);
  execFileSync("touch", ["-d", `@${now}`, join(dir, "new.jsonl")]);
  const got = libSession.sessionFiles(dir).map((p) => p.split("/").pop());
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
  for (const n of ["findPiDist", "loadEntries", "leafTips", "branchOf", "sessionDirFor", "sessionFiles"]) {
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
const LEGACY = join(fileURLToPath(import.meta.url), "..", "tools", "legacy", "recover-thinking.py");

// The port's acceptance test is a comparison, and a comparison needs both sides. The
// archived Python is the reference (tools/legacy/README.md), so where python3 exists the
// suite runs it; where it doesn't, these tests skip rather than quietly becoming weaker
// than the milestone claims. A skip is visible in the report; an unrun comparison is not.
const HAVE_PY = (() => {
  try { execFileSync("python3", ["--version"], { stdio: "ignore" }); return true; }
  catch { return false; }
})();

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
const runPy = (args) => {
  const r = spawnSync("python3", [LEGACY, ...args], { encoding: "utf8" });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
};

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

test("pi-salvage lists exactly what the archived Python lists, with the branch column appended", (t) => {
  if (!HAVE_PY) return t.skip("python3 not installed — the legacy comparison cannot run");
  const path = salvageFixture();
  const py = runPy(["--session", path]);
  const mine = runCli(SALVAGE, ["--session", path]);
  assert.equal(mine.code, py.code, `exit codes differ: py ${py.code}, ours ${mine.code}`);
  const pyLines = py.out.split("\n");
  const myLines = mine.out.split("\n");
  // Ours may run longer, but only by the two lines this tool adds when there is more
  // than one tip to tell apart. Anything else in the surplus is an unexplained difference.
  const extra = myLines.slice(pyLines.length);
  assert.ok(extra.every((l) => l === "" || /^  (tips:|\d+ killed turns:)/.test(l)),
    `unexpected extra lines: ${JSON.stringify(extra)}`);
  pyLines.forEach((p, i) => {
    // The strongest form of "unchanged": every line the Python printed is a literal
    // prefix of ours, so the only difference is the appended column — including the
    // header, which means the field widths still agree character for character.
    assert.ok(myLines[i].startsWith(p),
      `line ${i}:\n  legacy: ${JSON.stringify(p)}\n  ours:   ${JSON.stringify(myLines[i])}`);
  });
  // And the column is real, not an empty pad.
  assert.ok(myLines.some((l) => l.endsWith("live")), "no live rows in a fixture that has them");
});

test("dumps are byte-identical to the archived Python, for every shape of killed turn", (t) => {
  if (!HAVE_PY) return t.skip("python3 not installed");
  const path = salvageFixture();
  for (const id of ["k1", "k2", "k3", "k4", "a3"]) {
    const py = runPy(["--session", path, id]);
    const mine = runCli(SALVAGE, ["--session", path, id]);
    assert.equal(mine.code, py.code, `${id}: exit ${mine.code} vs ${py.code}`);
    assert.equal(mine.out, py.out, `${id}: dump differs`);
    assert.ok(py.out.length > 0 || id === "k4", `${id}: nothing to compare`);
  }
});

test("sizes count characters, not UTF-16 code units", () => {
  // "a 🤔 and a plan" is 13 code points and 14 UTF-16 units. The size column is the index
  // is 14 code points and 15 UTF-16 units — the point being the 1-unit gap, which is what
  // `.length` would get wrong. Both numbers are checkable: python3 len() agrees below.
  const path = salvageFixture();
  const j = runCli(SALVAGE, ["--session", path, "--json"]);
  assert.equal(j.code, 0, j.err);
  const rows = j.out.trim().split("\n").map((l) => JSON.parse(l));
  const k1 = rows.find((r) => r.id === "k1");
  assert.equal(k1.thinking, 14, "counted UTF-16 units — Array.from, not .length");
  assert.equal(k1.text, "partial reply".length);
  if (HAVE_PY) {
    const py = runPy(["--session", path, "--json"]);
    const pyRow = py.out.trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.id === "k1");
    assert.equal(k1.thinking, pyRow.thinking);
  }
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
