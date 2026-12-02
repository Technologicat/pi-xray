#!/usr/bin/env node
/**
 * pi-transcript — turn a pi session file into a chat worth reading.
 *
 * The use case is specific: a session is 150 k tokens of which maybe a tenth is
 * conversation, and the rest is tool output the model read once. Hand that to another
 * model (Open WebUI on the phone) and there is no room left to discuss it. This tool
 * renders the *argument* — every user prompt, every assistant text block, every tool
 * call by name with its arguments — and shrinks or drops what only mattered at the
 * moment of execution.
 *
 * ## Two modes
 *
 *   pi-transcript                TRANSCRIPT: the whole history of a branch.
 *   pi-transcript --context      what pi would send right now — compaction-truncated,
 *                                branch-correct, built by pi's own
 *                                `buildSessionProjection`. The same anchor round
 *                                `pi-ctx` reports, in text.
 *
 * Transcript mode is a *rendering of the file*, so it shows work that pi's context has
 * already forgotten (everything before the last compaction) — which is the point: the
 * transcript is the record, `--context` is the working set. `pi-ctx` answers "how full
 * is it"; `--context` answers "then what does it currently contain".
 *
 * ## What fits in the budget
 *
 * `--budget N` (tokens, chars/4 as pi estimates them) walks a fixed ladder and stops
 * when the render fits, printing which steps it took:
 *
 *   1. tool results → none      4. older user prompts → head 1 500 chars
 *   2. thinking      → off      5. older assistant text → head 2 000 chars
 *   3. tool args     → 80 chars
 *
 * The ladder **never drops a user prompt or an assistant text block**, and never drops a
 * tool-call name: it truncates them, oldest first, because a cold reader needs the shape
 * of the argument end to end. Tool results and thinking are the two things a session can
 * afford to lose — they are what the model already read and what it thought in private —
 * and dropping them entirely is steps 1 and 2 rather than a slow squeeze of everything.
 *
 * Knobs (defaults in parentheses): `--tools summary|none|full` (`summary`),
 * `--results head:200|none|full` (`head:200`), `--args 240|full` (`240`),
 * `--thinking off|head:400|full` (`off`), `--summaries head:1200|none|full` (`head:1200`).
 * An explicit knob disables the ladder for that dimension: ask for `--results full` and
 * the tool tells you when the result no longer fits instead of lying about it.
 *
 * ## Selection
 *
 * `--session FILE`, `--cwd DIR`, `--agent-dir DIR`, `--last` as in `pi-ctx`; `--all`
 * renders every session of the directory in one document (a day's work, one paste);
 * `--leaf ID` renders the branch ending at an entry; `--branches` renders the trunk once
 * and then each extra tip under its own heading, so abandoned work is visible as
 * abandoned rather than silently omitted. `-o FILE` writes to a file.
 *
 * Nothing here imports pi unless `--context` (or a budget estimate) is asked for: a
 * transcript is a rendering of JSONL, and recovery of the record should not depend on
 * pi's accounting modules being where we expect them.
 */
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  pickSessionPath, agentDirFrom, sessionDirFor, sessionFiles,
  loadEntries, leafTips, branchOf, headerId, realpathOr, findPiDist,
} from "../lib/session.mjs";
import { computeUsage } from "../lib/context.mjs";
import { fmt } from "../lib/format.mjs";

function fail(code, msg) {
  process.stderr.write(`pi-transcript: ${msg}\n`);
  process.exit(code);
}

// ---------------------------------------------------------------------------
// Sizing
// ---------------------------------------------------------------------------

/**
 * chars/4 — pi's own estimate (`estimateTokens`), restated here because the budget is
 * a comparison between a rendered document and a model's window, and the yardstick has
 * to be the one the rest of this repo uses. It runs ~90% of a provider's count on
 * prose, so a render that fits by this measure fits in practice with a little to spare
 * and a lot of slack in the other direction on code-heavy sessions.
 */
const estTokens = (s) => Math.ceil(s.length / 4);

/** Head-truncate with a marker that says how much is missing, so the cut is legible. */
function head(s, n) {
  const t = String(s ?? "");
  if (n === Infinity || t.length <= n) return t;
  // Cut at a line boundary when one is near the limit: a half-line of a diff or a
  // traceback is the least informative possible prefix.
  let cut = t.lastIndexOf("\n", n);
  if (cut < n * 0.6) cut = n;
  return `${t.slice(0, cut)}\n… +${fmt(t.length - cut)} chars`;
}

/*
 * Argument *payloads* are a different kind of value from argument *identifiers*.
 * `write({path, content})` carries one short string that says what was done and one long
 * string that is the thing done; for a chat about the session the second is the least
 * informative byte in the record — the file is on disk, and the assistant text already
 * explains why it changed. So a payload key collapses to its size and the identifier keys
 * survive whole. This is the single largest lever measured: without it a session with a
 * few hundred file writes reaches no readable budget at all; with it the transcript keeps
 * every operation and every path.
 *
 * `--args full` is the escape hatch: verbatim, when the document should be the record.
 */
const PAYLOAD_KEYS = new Set(["content", "newtext", "oldtext", "text", "data", "body", "patch"]);

/** One tool-call argument list, compacted. Keys are never truncated; values may be. */
function compactArgs(args, limit, { elidePayload = true } = {}) {
  if (args === undefined || args === null) return "";
  if (limit === Infinity) return JSON.stringify(args);
  const trim = (v, key) => {
    if (typeof v === "string") {
      if (elidePayload && key && PAYLOAD_KEYS.has(String(key).toLowerCase()) && v.length > 40) {
        return `<${fmt(v.length)} chars>`;
      }
      return v.length > limit ? `${v.slice(0, limit)}…+${fmt(v.length - limit)}` : v;
    }
    if (Array.isArray(v)) return v.map((x) => trim(x, key));
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, val] of Object.entries(v)) o[k] = trim(val, k);
      return o;
    }
    return v;
  };
  return JSON.stringify(trim(args));
}

/** `2026-12-03T01:15:04.123Z` → `01:15:04` (per-turn), or `2026-12-03 01:15` (headers). */
const hhmmss = (ts) => String(ts ?? "").slice(11, 19);
const dateMin = (ts) => String(ts ?? "").slice(0, 16).replace("T", " ");

// ---------------------------------------------------------------------------
// Knob parsing
// ---------------------------------------------------------------------------

/**
 * `none | full | head | head:400` → `none | Infinity | 400`.
 *
 * Parsed to a *number of characters* where Infinity means "everything", so the renderer
 * has one kind of policy to apply rather than branching on three words at every use
 * site. The words stay at the surface, where they are typed.
 */
function parseSize(spec, def, { allowHead = true } = {}) {
  if (spec === undefined) return def;
  const s = String(spec);
  if (s === "none") return 0;
  if (s === "full") return Infinity;
  const m = /^head(?::(\d+))?$/.exec(s);
  if (m) return allowHead ? (m[1] ? Number(m[1]) : def) : def;
  if (/^\d+$/.test(s)) return Number(s);
  fail(2, `cannot read ${s} as none|full|head[:N]`);
}

// ---------------------------------------------------------------------------
// Transcript rendering
// ---------------------------------------------------------------------------

/**
 * Render one branch of a session as a document.
 *
 * The entry types are handled as a dispatcher rather than a message-only loop, because
 * a session file is not only messages: compactions, model changes and thinking-level
 * changes are all decisions a cold reader needs in sequence, and dropping them would
 * leave the transcript unable to explain why the model changed its mind mid-session (or,
 * worse, why its context restarted).
 */
function renderBranch(entries, opts, { on }) {
  const k = opts.knobs;
  const out = [];
  const seenCalls = new Map();     // call signature → times seen
  const firstCallLine = new Map(); // signature → index in `out`, for the ×N annotation
  let modelTag = "";
  let thinkTag = "";

  for (const e of entries) {
    if (e.type === "session") continue;

    if (e.type === "compaction") {
      out.push(`\n⟪ compaction ${hhmmss(e.timestamp)} — ${fmt(e.tokensBefore)} tokens before,`
        + ` keeping from ${String(e.firstKeptEntryId ?? "?").slice(0, 8)}`
        + (on ? ` [${on}]` : "") + " ⟫");
      if (k.summaries && e.summary) out.push(head(e.summary, k.summaries));
      continue;
    }
    if (e.type === "model_change") {
      out.push(`\n⟫ ${hhmmss(e.timestamp)} model → ${e.provider}/${e.modelId}`);
      continue;
    }
    if (e.type === "thinking_level_change") {
      out.push(`\n⟫ ${hhmmss(e.timestamp)} thinking → ${e.thinkingLevel}`);
      continue;
    }
    if (e.type !== "message") {
      // Unknown record types get a one-line stub rather than silence: an unreadable
      // entry in a record is a fact about the record, and a reader should see it.
      out.push(`\n⟫ ${hhmmss(e.timestamp)} [${e.type}]`);
      continue;
    }

    const m = e.message;
    const role = m?.role;

    if (role === "system") {
      // pi's system prompt is sections (preamble, project instructions, tool schemas).
      // A transcript notes its size rather than reproducing it: it is the largest single
      // block in the session and it is not conversation.
      const chars = Object.values(m.sections ?? {}).reduce((a, s) => a + String(s).length, 0)
        + String(m.content ?? "").length;
      out.push(`\n## ${hhmmss(e.timestamp)} system  [${fmt(chars)} chars of prompt, elided]`);
      continue;
    }

    if (role === "user") {
      const text = (m.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
      out.push(`\n## ${hhmmss(e.timestamp)} user${on ? ` [${on}]` : ""}`);
      out.push(head(text, opts.userLimit(e)));
      continue;
    }

    if (role === "toolResult") {
      if (!k.results) continue;
      const text = (m.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
      out.push(`  ← ${m.toolName ?? "?"}${m.isError ? " ERROR" : ""} [${fmt(text.length)} chars]`
        + (k.results === Infinity ? `\n${text}` : `\n  ${head(text, k.results).replace(/\n/g, "\n  ")}`));
      continue;
    }

    if (role === "assistant") {
      const raw = `${m.provider}/${m.model}`;
      if (raw !== modelTag) { modelTag = raw; out.push(`\n### ${hhmmss(e.timestamp)} assistant · ${raw}`); }
      // Thinking and reasoning level are tagged once per model, not per round: a round
      // that changed the reasoning level emits its own ⟫ line above.
      if (m.thinkingLevel && m.thinkingLevel !== thinkTag) {
        thinkTag = m.thinkingLevel;
        out.push(`    thinking=${m.thinkingLevel}${m.stopReason ? ` · stop=${m.stopReason}` : ""}`);
      } else if (m.stopReason && ["length", "aborted", "error"].includes(m.stopReason)) {
        // A killed round is a fact a cold reader must see, or the transcript reads as a
        // clean exchange that simply moved on.
        out.push(`    ⚠ round ${m.stopReason}${k.thinking || k.text ? "" : " (its thinking is in pi-salvage)"}`);
      }

      for (const b of m.content ?? []) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "thinking") {
          if (!k.thinking || !b.thinking) continue;
          out.push(`    · thinking: ${head(b.thinking, k.thinking).replace(/\n/g, "\n      ")}`);
        } else if (b.type === "text") {
          if (b.text) out.push(head(b.text, opts.textLimit(e)));
        } else if (b.type === "toolCall" || b.type === "tool_use") {
          if (k.tools === "none") continue;
          const name = b.name ?? "?";
          const argStr = compactArgs(b.arguments ?? b.input, k.args,
            { elidePayload: k.args !== Infinity });
          const line = `  → ${name}(${argStr})`;
          // A retry loop is one fact, not twenty. Identical calls (name and arguments
          // alike) print once, with ×N on that line — annotated afterwards, because the
          // count is not known when the line is emitted. `ls -la` six times while looking
          // for a file is noise by the third repeat and information the first time.
          if (opts.state?.dedup && seenCalls.has(line)) {
            const n = seenCalls.get(line) + 1;
            seenCalls.set(line, n);
            out[firstCallLine.get(line)] = `${line} ×${n}`;
          } else {
            if (!seenCalls.has(line)) firstCallLine.set(line, out.length);
            seenCalls.set(line, 1);
            out.push(line);
          }
        }
      }
      continue;
    }

    out.push(`\n## ${hhmmss(e.timestamp)} ${role ?? "?"}`);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** Which entries to render, and how to label them when there is more than one branch. */
function branchesToRender(entries, flags) {
  const tips = leafTips(entries);
  const liveId = entries.filter((e) => e.type !== "session").at(-1)?.id;
  if (flags.leaf) {
    if (!entries.some((e) => e.id === flags.leaf)) fail(2, `no entry ${flags.leaf} in this session`);
    return [{ entries: branchOf(entries, flags.leaf), label: `leaf ${String(flags.leaf).slice(0, 8)}` }];
  }
  if (flags.branches) {
    // Render the trunk once. The trunk is the shared prefix of every tip's path, which
    // is exactly what "already printed" means here — so each branch after the first
    // emits only the entries no earlier branch covered.
    const seen = new Set();
    const out = [];
    tips.forEach((t, i) => {
      const path = branchOf(entries, t.id);
      const fresh = path.filter((e) => !seen.has(e.id));
      path.forEach((e) => seen.add(e.id));
      if (!fresh.length && i > 0) return;
      out.push({
        entries: i === 0 ? path : fresh,
        label: i === 0
          ? (t.id === liveId ? "trunk + live branch" : "trunk + branch")
          : `branch ${t.id === liveId ? "live" : `t${i + 1}`}`,
      });
    });
    return out;
  }
  return [{ entries: branchOf(entries, undefined), label: null }];
}

/*
 * Range scoping, and why it exists rather than a smarter ladder.
 *
 * Measured on a session whose context reads 173 k tokens: fully degraded, the whole-file
 * render is 37 k, and the breakdown says why it stops there — 60% of what is left is
 * prompt and reply prose (174 prompts, ~500 reply blocks, ~135 chars each after
 * truncation, most blocks shorter than their cap already), 36% is 520 tool-call lines.
 * Reaching 20 k from that would mean either dropping whole turns or cutting every block
 * to a line, and both stop being the conversation the tool exists to preserve.
 *
 * So the budget is not the only axis: a long session fits another model by being
 * *ranged*, not by being abraded. `--turns 40` gives the last forty prompts and everything
 * after the first of them, at full fidelity for that stretch; the ladder then has little
 * left to do. This is also what the workflow wants — "what happened this afternoon" is a
 * range question, and a document that says which range it covers is honest about itself.
 */
function parseWhen(spec) {
  const s = String(spec);
  const rel = /^-(\d+)([smhdw]?)$/.exec(s);
  if (rel) {
    const mult = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5, "": 1e3 }[rel[2]];
    return Date.now() - Number(rel[1]) * mult;
  }
  const t = Date.parse(s.includes("T") ? s : `${s}T00:00:00`);
  if (Number.isNaN(t)) fail(2, `cannot read --since ${s} (try 2026-11-26, 2026-11-26T08:00, -6h, -3d)`);
  return t;
}

/** Trim a chronological entry list to `--since` / `--last`, returning what it kept. */
function scopeRange(entries, flags) {
  let out = entries;
  const notes = [];
  if (flags.since) {
    const t = parseWhen(flags.since);
    const kept = out.filter((e) => !e.timestamp || Date.parse(e.timestamp) >= t);
    notes.push(`since ${flags.since}: ${kept.length} of ${out.length} entries`);
    out = kept;
  }
  if (flags.turns) {
    const n = Number(flags.turns);
    if (!/^\d+$/.test(String(flags.turns))) fail(2, "--turns wants a number of user turns");
    const users = out.filter((e) => e.type === "message" && e.message?.role === "user");
    if (users.length > n) {
      const cutEntry = users[users.length - n];
      const at = out.indexOf(cutEntry);
      // Markers before the cut are dropped with it, but the session header stays: a
      // fragment that lost its header cannot say what it is a fragment of.
      out = out.filter((e, i) => i >= at || e.type === "session");
      notes.push(`last ${n} of ${users.length} user turns`);
    } else if (users.length) {
      notes.push(`all ${users.length} user turns (${n} requested)`);
    }
  }
  return { entries: out, note: notes.length ? notes.join(" · ") : null };
}

/** The document header: enough provenance that a fragment is still attributable. */
function docHeader(path, entries, opts, stats) {
  const sid = String(headerId(path, entries) ?? "").slice(0, 8);
  const cwd = entries[0]?.cwd ?? "?";
  const ts0 = entries.find((e) => e.timestamp)?.timestamp;
  const ts1 = entries.filter((e) => e.timestamp).at(-1)?.timestamp;
  const tips = leafTips(entries).length;
  const L = [];
  L.push(`# transcript of ${path}`);
  L.push(`# session ${sid} · cwd ${cwd} · ${dateMin(ts0)} → ${dateMin(ts1)}`
    + ` · ${entries.length} entries, ${tips} tip${tips === 1 ? "" : "s"}`);
  L.push(`# tools=${opts.knobText.tools} results=${opts.knobText.results}`
    + ` args=${opts.knobText.args} thinking=${opts.knobText.thinking}`
    + ` summaries=${opts.knobText.summaries}`);
  if (stats?.rangeNote) L.push(`# range: ${stats.rangeNote} — other turns exist in the session`);
  if (stats?.fitNote) L.push(`# ${stats.fitNote}`);
  return L.join("\n");
}

// ---------------------------------------------------------------------------
// The budget ladder
// ---------------------------------------------------------------------------

/*
 * Ordered degradation. Each step names what it costs in the fit note, because a
 * document that quietly shrank is a document someone will later mistake for the whole
 * exchange. Cumulative: step 4 implies 1–3 already applied.
 *
 * The order is by "least missed by a cold reader", not by bytes saved. Tool results are
 * first because they are the largest single class and the model's *observations*, not
 * its claims; thinking second because it is the draft, and `pi-salvage` exists for the
 * case where the draft is the point; argument values third because the name plus a
 * prefix of the arguments still says what was done to what. Only then does the ladder
 * touch prose, oldest first, keeping the recent turns whole — the end of a session is
 * where the answer lives.
 */
const LADDER = [
  { key: "results", applies: (k) => k.results > 0, apply: (k) => { k.results = 0; },
    note: "tool results dropped" },
  { key: "thinking", applies: (k) => k.thinking > 0, apply: (k) => { k.thinking = 0; },
    note: "thinking dropped" },
  { key: "args", applies: (k) => k.args > 80, apply: (k) => { k.args = 80; },
    note: "argument values capped at 80 chars" },
  { key: "dedup", applies: () => true, apply: (k, st) => { st.dedup = true; },
    note: "repeated identical tool calls collapsed (×N)" },
  { key: "args2", applies: (k) => k.args > 40, apply: (k) => { k.args = 40; },
    note: "argument values capped at 40 chars" },
  { key: "user", applies: () => true, apply: (k, st) => { st.truncUser = true; },
    note: "older user prompts → 800 chars" },
  { key: "text", applies: () => true, apply: (k, st) => { st.truncText = true; },
    note: "older assistant text → 600 chars" },
  { key: "far", applies: () => true, apply: (k, st) => { st.farUser = true; st.farText = true; },
    note: "far past sketched at 200 chars" },
];

// How many recent turns the prose steps leave alone. Five prompts and three rounds: the
// last exchange and its immediate context, which is what a reader must have verbatim to
// know what the session concluded.
const KEEP_USER = 5;
const KEEP_TEXT = 3;

/*
 * Two age tiers, because "older" is not one category. A session's middle is where the
 * reasoning that survived lives — 600 chars of it still reads as argument. Its far past is
 * where the settled decisions live, and by then the *shape* is enough: who asked for what,
 * what the reply claimed, in what order. So the far tier sketches (200 chars) rather than
 * summarising — a sketch is still the model's own words, and a summary would be a second
 * document with an author.
 *
 * Nothing is dropped at either tier. That is the load-bearing part of the design: a
 * transcript that elides whole turns stops being the record and becomes an abstract, and
 * the difference is invisible to a reader who wasn't there.
 */
const TIER_MID = { user: 800, text: 600 };
const TIER_FAR = { user: 200, text: 200 };
// The far tier starts this far back: 20 prompts / 15 rounds before the end is "past".
const FAR_USER = 20;
const FAR_TEXT = 15;

/**
 * Build the render options for one attempt, and the id sets the "older…" limits consult.
 *
 * The sets are computed from the rendered branch rather than from the whole file: on
 * `--branches`, "the last five prompts" means five on the branch being read, not five
 * scattered across tips, and a truncated recent prompt on the live branch is exactly the
 * mistake the constant exists to prevent.
 */
const k0 = (v) => (v === undefined ? Infinity : v);

function makeOpts(knobs, entries, explicit, state = { truncUser: false, truncText: false, dedup: false, farUser: false, farText: false }) {
  const msgs = entries.filter((e) => e.type === "message");
  const userIds = msgs.filter((e) => e.message?.role === "user").map((e) => e.id);
  const asstIds = msgs.filter((e) => e.message?.role === "assistant").map((e) => e.id);
  const opts = {
    knobs,
    explicit,
    state,
    // The limit functions answer "how much of this turn?", returning Infinity for the
    // recent tier. They read the ladder's flags off `state` at render time, so one opts
    // object stays valid across attempts.
    userLimit: (e) => (!state.truncUser || userIds.slice(-KEEP_USER).includes(e.id))
      ? k0(knobs.user)
      : (state.farUser && !userIds.slice(-FAR_USER).includes(e.id)
        ? Math.min(k0(knobs.user), TIER_FAR.user)
        : Math.min(k0(knobs.user), TIER_MID.user)),
    textLimit: (e) => (!state.truncText || asstIds.slice(-KEEP_TEXT).includes(e.id))
      ? k0(knobs.text)
      : (state.farText && !asstIds.slice(-FAR_TEXT).includes(e.id)
        ? Math.min(k0(knobs.text), TIER_FAR.text)
        : Math.min(k0(knobs.text), TIER_MID.text)),
    olderUserLimit: (e) => state.truncUser && !userIds.slice(-KEEP_USER).includes(e.id),
    olderTextLimit: (e) => state.truncText && !asstIds.slice(-KEEP_TEXT).includes(e.id),
  };
  return opts;
}

const knobText = (k, explicit, key) => {
  const v = k[key];
  const base = v === Infinity ? "full" : v === 0 ? "none" : String(v);
  return explicit.has(key) ? `${base}*` : base;
};

/**
 * Render, degrading until it fits. Returns the document, the knobs used, and a note
 * naming every step taken — or naming the over-shoot when the ladder bottomed out.
 */
function fitDocument(entries, baseKnobs, explicit, budget, render) {
  const knobs = { ...baseKnobs };
  // One state object for the whole ladder: the prose steps flip flags on it, and a fresh
  // object per attempt would mean step 5 silently un-applying step 4 — the render would
  // grow again exactly when it was supposed to shrink, and the loop would only terminate
  // by running out of steps.
  const state = { truncUser: false, truncText: false, dedup: false };
  const applied = [];
  let attempt = 0;
  while (true) {
    const opts = makeOpts(knobs, entries, explicit, state);
    const body = render(opts);
    const tokens = estTokens(body);
    // `>=`, not `>`: attempt indexes LADDER on the next line, so the last rung is
  // LADDER.length - 1 and reaching length means the ladder is spent.
    if (!budget || tokens <= budget || attempt >= LADDER.length) {
      const skipped = [];
      let fitNote;
      if (!budget) fitNote = "no budget set, no degradation applied";
      else if (tokens <= budget) {
        fitNote = `fits the ${fmt(budget)}-token budget` + (applied.length
          ? ` by: ${applied.join(", ")}` : " with no degradation");
      } else {
        for (const step of LADDER) if (explicit.has(step.key)) skipped.push(`--${step.key} kept as asked`);
        fitNote = `OVER budget: ${fmt(tokens)} vs ${fmt(budget)} even fully degraded`
          + (skipped.length ? ` (${skipped.join("; ")})` : "")
          + " — narrow the branch (--leaf) or a shorter range";
      }
      return { body, knobs, opts, tokens, fitNote };
    }
    const step = LADDER[attempt];
    attempt++;
    // Two reasons to pass a rung over: the knob was set explicitly (the user asked to see
    // tool results, so they stay and the document *says* it is too big — a silent override
    // would hand back something that looks like the session and isn't), or the setting is
    // already there and the rung would save nothing.
    if (explicit.has(step.key) || !(step.applies ?? (() => true))(knobs, state)) continue;
    step.apply(knobs, state);
    applied.push(step.note);
  }
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const WITH_VALUE = new Set(["session", "cwd", "agent-dir", "leaf", "budget", "o",
  "tools", "results", "args", "thinking", "summaries", "user", "text", "turns", "since"]);
const BOOL = new Set(["context", "branches", "all", "last", "help", "transcript"]);

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      if (a === "-o") { flags.o = argv[++i]; continue; }
      fail(2, `unexpected argument ${a}\nTry: pi-transcript --help`);
    }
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
    fail(2, `unknown flag --${key}\nTry: pi-transcript --help`);
  }
  return flags;
}

const HELP = `pi-transcript — a pi session as a chat worth reading

  pi-transcript                 TRANSCRIPT of the live branch of this shell's session
  pi-transcript --context       what pi would send right now (its own projection)
  pi-transcript --branches      trunk once, then each other tip, labelled
  pi-transcript --all           every session of this directory, one document
  pi-transcript --budget 20000  degrade until the render fits, and say how
  pi-transcript -o out.md       write to a file

  --tools summary|none|full     tool calls (summary: one line each)
  --results head:200|none|full  tool output
  --args 240|full               tool-call argument values
  --thinking off|head:400|full  thinking blocks
  --summaries head:1200|none|full   compaction summaries
  --user full|N  --text full|N      caps on prompt / reply text (the ladder's tiers)
  --turns N           render the last N user turns only (a range, not a summary)
                      (--last keeps its pi-ctx meaning: newest session, not N of anything)
  --since WHEN        render from WHEN on: 2026-11-26, 2026-11-26T08:00, or -6h / -3d

  --session FILE · --cwd DIR · --agent-dir DIR · --last · --leaf ID

The transcript is the file's record: it includes work pi's context has already
forgotten (everything before the last compaction). --context is the working set
instead, built by pi's own buildSessionProjection, and reports the same token count
and anchor round pi-ctx does. Values marked * above were set explicitly and are never
overridden by the budget ladder — the document says so when it does not fit.`;

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) { process.stdout.write(HELP + "\n"); return 0; }
  if (flags.budget && !/^\d+$/.test(String(flags.budget))) fail(2, "--budget wants a token count");

  const agentDir = agentDirFrom(flags);
  const cwd = resolve(flags.cwd ?? process.cwd());
  const budget = flags.budget ? Number(flags.budget) : 0;

  const baseKnobs = {
    tools: flags.tools && ["summary", "none", "full"].includes(flags.tools) ? flags.tools
      : flags.tools ? fail(2, `--tools wants summary|none|full`) : "summary",
    results: parseSize(flags.results, 200),
    args: parseSize(flags.args, 240, { allowHead: false }),
    thinking: parseSize(flags.thinking, 0),
    summaries: parseSize(flags.summaries, 1200),
    user: parseSize(flags.user, Infinity, { allowHead: false }),
    text: parseSize(flags.text, Infinity, { allowHead: false }),
  };
  const explicit = new Set(["tools", "results", "args", "thinking", "summaries", "user", "text"]
    .filter((k) => flags[k] !== undefined));

  // ---- pick the sessions ---------------------------------------------------
  let paths;
  if (flags.all) {
    const dir = sessionDirFor(cwd, agentDir);
    paths = sessionFiles(dir);
    if (!paths.length) fail(1, `no session files in ${dir}\n(try --cwd DIR, or --session FILE)`);
  } else {
    paths = [pickSessionPath({
      session: flags.session, cwd, agentDir,
      honorEnv: !flags.cwd && !flags.last,
    })];
  }

  // ---- --context needs pi's own projection --------------------------------- 
  let pi = null;
  if (flags.context) {
    const { dist } = findPiDist();
    pi = {
      sm: await import(join(dist, "core/session-manager.js")),
      cp: await import(join(dist, "core/compaction/compaction.js")),
    };
  }

  const docs = [];
  for (const path of paths) {
    const { entries, skipped } = loadEntries(path);
    if (!entries.length) { process.stderr.write(`pi-transcript: ${path} has no parseable entries\n`); continue; }

    if (flags.context) {
      const usage = computeUsage(pi, entries, flags.leaf ? flags.leaf : undefined);
      const projected = usage.projection?.entries?.length
        ? usage.projection.entries.map((e) => e.sourceEntry)
        : usage.branch;
      const render = (opts) => {
        const body = branchesToOneText(scopeRange(projected, flags).entries, opts);
        const note = projected.length !== entries.length
          ? `\n⟪ pi's projection holds ${fmt(projected.length)} of ${fmt(entries.length)} entries`
            + ` — the rest predates the last compaction or sits on another branch ⟫\n`
          : "";
        return note + body;
      };
      const { body, knobs, tokens, fitNote } = fitDocument(projected, baseKnobs, explicit, budget, render);
      const kText = { tools: knobText(knobs, explicit, "tools"), results: knobText(knobs, explicit, "results"),
        args: knobText(knobs, explicit, "args"), thinking: knobText(knobs, explicit, "thinking"),
        summaries: knobText(knobs, explicit, "summaries") };
      docs.push([
        `# context of ${path}`,
        `# session ${String(headerId(path, entries) ?? "").slice(0, 8)} · cwd ${entries[0]?.cwd ?? "?"}`,
        `# used ${fmt(usage.tokens)} tokens [${usage.source}] · anchor round ${usage.usageRoundId ?? "none"}`,
        `# render ≈ ${fmt(tokens)} tokens (${fitNote}) · tools=${kText.tools} results=${kText.results}`
        + (scopeRange(projected, flags).note ? `\n# range: ${scopeRange(projected, flags).note}` : ""),
        body.trim(),
      ].join("\n"));
      continue;
    }

    // A range that selects nothing is a wrong --since/--turns, not an empty session: the
    // alternative is a well-formed document that says nothing, which is the shape of a
    // silent failure. Checked on the branch that would be rendered, not on the file.
    const preview = flags.branches
      ? branchesToRender(entries, flags).flatMap((b) => scopeRange(b.entries, flags).entries)
      : scopeRange(branchOf(entries, flags.leaf ? flags.leaf : undefined), flags).entries;
    if (!preview.some((e) => e.type === "message" && e.message?.role)) {
      fail(2, `the selected range holds no turns of ${path}`
        + (flags.since ? ` (--since ${flags.since})` : "")
        + (flags.turns ? ` (--turns ${flags.turns})` : "")
        + "\n  the session has entries; widen the range or drop it");
    }

    // ---- TRANSCRIPT mode ---------------------------------------------------
    const render = (opts) => {
      const parts = branchesToRender(entries, flags).map((b) => {
        const text = renderBranch(scopeRange(b.entries, flags).entries, opts, { on: b.label });
        return b.label && flags.branches ? `\n=== ${b.label} ===\n${text}` : text;
      });
      return parts.join("\n");
    };
    const { body, knobs, tokens, fitNote } = fitDocument(entries, baseKnobs, explicit, budget, render);
    const kt = {
      tools: knobText(knobs, explicit, "tools"), results: knobText(knobs, explicit, "results"),
      args: knobText(knobs, explicit, "args"), thinking: knobText(knobs, explicit, "thinking"),
      summaries: knobText(knobs, explicit, "summaries"),
    };
    const rangeNote = scopeRange(branchOf(entries, flags.leaf ? flags.leaf : undefined), flags).note;
    const header = docHeader(path, entries,
      { knobText: kt },
      { fitNote: `${fitNote}; render ≈ ${fmt(tokens)} tokens`, rangeNote });
    docs.push(header + "\n" + body);
    if (skipped.length) {
      process.stderr.write(`pi-transcript: ${path}: ${skipped.length} unparseable line(s) skipped`
        + ` (line ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? ", …" : ""})\n`);
    }
  }

  if (!docs.length) fail(1, "nothing to render");
  const out = docs.join("\n\n---\n\n").trimEnd() + "\n";
  if (flags.o) {
    writeFileSync(flags.o, out);
    process.stderr.write(`pi-transcript: wrote ${flags.o} (${fmt(out.length)} chars,`
      + ` ≈ ${fmt(estTokens(out))} tokens)\n`);
  } else {
    process.stdout.write(out);
  }
  return 0;
}

/** Render a plain entry list (no branch labelling) — the --context path. */
function branchesToOneText(entries, opts) {
  return renderBranch(entries, opts, { on: null });
}

// ---------------------------------------------------------------------------
// Entry point / module surface
// ---------------------------------------------------------------------------

const IS_MAIN = !!process.argv[1]
  && realpathOr(fileURLToPath(import.meta.url)) === realpathOr(process.argv[1]);
if (IS_MAIN) {
  // `process.exitCode`, not `process.exit()`. stdout to a pipe is asynchronous, so exiting
  // discards whatever is still buffered — which for a 1.3 MB transcript is most of it. The
  // symptom is a truncated document and exit status 0: a silent data loss that only shows
  // up on the large case, and the whole point of this tool is the large case. Letting the
  // process exit by running off the end lets Node drain the pipe first. (Output to a
  // terminal or a file is synchronous, which is why a small smoke run never shows it.)
  main().then((code) => { process.exitCode = code ?? 0; }).catch((err) => {
    if (err?.exitCode) {
      process.stderr.write(`pi-transcript: ${err.message}\n`);
      process.exitCode = err.exitCode;
      return;
    }
    process.stderr.write(`pi-transcript: ${err?.stack ?? err}\n`);
    process.exitCode = 1;
  });
}

export { renderBranch, branchesToRender, docHeader, estTokens, compactArgs, head, parseSize };
