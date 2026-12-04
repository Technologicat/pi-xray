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
 * `--results`, `--args`, `--thinking`, `--user`, `--text` and `--summaries` all take a
 * **cap**: `none | full | head:N | recent:N | N`, where a bare `N` is tiered by age — N chars
 * while the round is live, and past that whatever the dimension is still worth reading. The
 * defaults are `results 200`, `args 240`, `thinking off`, `summaries 1200`, prose full.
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
  pickSessionPath, agentDirFrom, sessionDirFor, resolveSessionDir, sessionFiles,
  loadEntries, leafTips, branchOf, headerId, realpathOr, findPiDist, importPi,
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

/*
 * A **cap** answers "how many characters of this entry?" — and the honest answer depends on
 * how old the entry is, so a cap is a function of age tier rather than a number.
 *
 * Three tiers, one rule for every dimension. A tier is a property of the *round* — a user
 * prompt and everything up to the next one — measured from the end of the branch being
 * rendered. One rule rather than one per dimension because "how old is this?" must not have
 * five answers in the same document: a call that reads as recent for its arguments and as
 * far past for its thinking is exactly what per-dimension thresholds drift into, and nothing
 * in the output would show it.
 *
 * Caps are monotone — older text is never longer than newer — which is what lets `recent:400`
 * mean "400 where it is live" without each dimension inventing a tail. The tail comes from
 * PAST: what a dimension keeps once a round is no longer live. Thinking and tool output keep
 * nothing, because the draft and the observation were for the moment of use. Prose keeps a
 * sketch, because an empty prompt is a hole in the record rather than a small one. Arguments
 * keep enough to say what was done to what — an operation without its arguments is a
 * different fact, not a shorter one, so its past tiers have a floor rather than zero.
 */
/*
 * The recent tier is five rounds, and the number is worth its own comment because it looks
 * arbitrary. It came from the first version's `KEEP_USER = 5` — "the last exchange and its
 * immediate context" — which is a taste call. Here is the measurement behind keeping it:
 *
 * pi keeps `keepRecentTokens = 20 000` verbatim across a compaction. Over the twelve largest
 * sessions on this machine, the rounds that fit inside that window are a median of **34** when
 * a round is counted as its prose, and a median of **5** (range 1–11) when it is counted the
 * way pi counts context — prose plus thinking plus tool output plus argument payloads. Five is
 * the ruler that matches pi's, so the transcript's "kept whole" region is about what pi itself
 * would still be holding.
 *
 * The honest caveat is the spread: 1 to 11 is not a tight cluster, because round size varies by
 * an order of magnitude between a debugging crawl and a one-question-one-answer stretch. The
 * alternative is to tier on tokens rather than rounds — the same 20 000, adaptive — which is
 * ~15 lines of backward walk over rounds and makes the far tier rare on short sessions (where
 * "everything is live" is the correct answer anyway).
 */
const RECENT_ROUNDS = 5;
const FAR_ROUNDS = 20;     // this far back, the shape of the thing is enough

const TIERS = ["recent", "mid", "far"];
const flat = (n) => ({ recent: n, mid: n, far: n });
/** Clamp so no tier exceeds the one before it. Every cap in the program is built through here. */
const mono = ([r, m, f]) => ({ recent: r, mid: Math.min(r, m), far: Math.min(Math.min(r, m), f) });
const anyCap = (c) => TIERS.some((t) => c[t] > 0);
const lower = (c, t) => mono([Math.min(c.recent, t.recent), Math.min(c.mid, t.mid), Math.min(c.far, t.far)]);
const lowers = (c, t) => TIERS.some((t2) => t[t2] < c[t2]);

/** What a dimension keeps once a round is past live. `null` = the dimension is not tiered. */
const PAST = {
  thinking: flat(0),
  results: flat(0),
  user: mono([Infinity, 800, 200]),
  text: mono([Infinity, 600, 200]),
  args: mono([Infinity, 120, 60]),
  summaries: null,
};

/**
 * `none | full | head[:N] | recent[:N] | N` → a cap.
 *
 * A bare number is **tiered**: `--thinking 400` means 400 chars of thinking where the
 * reasoning is still live, and none where it has settled. That is the shape the user asked
 * for when they pointed out that far-past reasoning at 400 chars is noise in essentially
 * every session — the tiered form is the default meaning, not a variant that has to earn
 * its keep. `head:400` stays as the flat form for a sketch everywhere, `full` is everything,
 * and `recent:N` is the bare number spelled out.
 *
 * `summaries` is the one dimension that is not tiered, and the reason is countable: a session
 * holds a handful of compaction summaries, each a boundary a reader needs in sequence, so
 * tiering them cannot save anything worth the exception.
 */
function parseCap(dim, spec, def) {
  if (spec === undefined) return def;
  const t = String(spec);
  if (t === "none" || t === "off" || t === "0") return flat(0);
  if (t === "full") return flat(Infinity);
  const h = /^head(?::(\d+))?$/.exec(t);
  if (h) return h[1] ? flat(Number(h[1])) : def;
  const r = /^recent(?::(\d+))?$/.exec(t);
  if (r) {
    if (!PAST[dim]) fail(2, `--${dim} is not tiered — a session holds a handful of these.`
      + ` Use none|full|head[:N]|N.`);
    return mono([r[1] ? Number(r[1]) : def.recent, PAST[dim].mid, PAST[dim].far]);
  }
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    return PAST[dim] ? mono([n, PAST[dim].mid, PAST[dim].far]) : flat(n);
  }
  fail(2, `cannot read ${t} for --${dim} as none|full|head[:N]|recent[:N]|N`);
}

/*
 * The defaults, spelled through the same parser a user's flag goes through: results 200,
 * args 240, thinking off, summaries 1200, prose full. Building them with parseCap rather than
 * hand-writing cap objects means the default for a dimension *is* the value you get by typing
 * that number — one rule for the tier policy instead of two that can drift apart.
 *
 * The visible consequence is worth stating because it changes what a plain render shows: by
 * default the recent rounds keep their tool output and their argument prefixes, and the
 * settled past keeps the operation, the error flag and the size instead of a stump of a 40 KB
 * log. `--results head:200` is the flat form for anyone who wants the stump everywhere.
 */
const DEFAULT_CAPS = {
  results: parseCap("results", "200", flat(0)),
  args: parseCap("args", "240", flat(0)),
  thinking: flat(0),
  summaries: flat(1200),
  user: flat(Infinity),
  text: flat(Infinity),
};

/**
 * The tier of an entry, from how far its round sits from the end of the branch.
 *
 * Rounds are counted in user prompts, so a prompt and the replies it provoked share a
 * tier: they are one exchange, and cutting an answer while keeping its question — or the
 * other way round — would leave a pair that misreads as a refusal.
 */
function tierOf(entries) {
  let rank = -1;
  const rankOf = new Map();
  for (const e of entries) {
    const role = e.type === "message" ? e.message?.role : null;
    if (role === "user") rank += 1;
    if (role === "user" || role === "assistant" || role === "toolResult") rankOf.set(e.id, Math.max(rank, 0));
  }
  const last = Math.max(rank, 0);
  return (id) => {
    const r = rankOf.get(id);
    if (r === undefined) return "far";      // outside any round: as past as this tool cares
    const back = last - r;
    return back < RECENT_ROUNDS ? "recent" : back >= FAR_ROUNDS ? "far" : "mid";
  };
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
      const sLim = opts.cap("summaries", e);
      if (sLim && e.summary) out.push(head(e.summary, sLim));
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
      out.push(head(text, opts.cap("user", e)));
      continue;
    }

    if (role === "toolResult") {
      // A tier's 0 and the dimension's `none` are different questions: the first is "not its
      // body", the second is "this dimension is not in the document". The one-line summary —
      // which tool, whether it errored, how large the output was — survives a tier's zero,
      // because the error flag and the size are recorded nowhere else: the `→` line is the
      // intent, this is the outcome. Thinking gets no such treatment, and deliberately —
      // there is nothing a far-past `thinking existed, 1 204 chars` line would tell a reader
      // that is worth a line per round for two hundred rounds.
      if (!opts.capAny("results")) continue;
      const rLim = opts.cap("results", e);
      const text = (m.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
      out.push(`  ← ${m.toolName ?? "?"}${m.isError ? " ERROR" : ""} [${fmt(text.length)} chars]`
        + (rLim === Infinity ? `\n${text}`
          : rLim > 0 ? `\n  ${head(text, rLim).replace(/\n/g, "\n  ")}` : ""));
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
        out.push(`    ⚠ round ${m.stopReason}`
          + (opts.cap("thinking", e) || opts.cap("text", e) ? "" : " (its thinking is in pi-salvage)"));
      }

      for (const b of m.content ?? []) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "thinking") {
          const tLim = opts.cap("thinking", e);
          if (!tLim || !b.thinking) continue;
          out.push(`    · thinking: ${head(b.thinking, tLim).replace(/\n/g, "\n      ")}`);
        } else if (b.type === "text") {
          if (b.text) out.push(head(b.text, opts.cap("text", e)));
        } else if (b.type === "toolCall" || b.type === "tool_use") {
          if (k.tools === "none") continue;
          const name = b.name ?? "?";
          const aLim = opts.cap("args", e);
          const argStr = compactArgs(b.arguments ?? b.input, aLim,
            { elidePayload: aLim !== Infinity });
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
  // The prose caps get a line of their own, and only when they bite: a default render keeps
  // every word, and printing "full" five times a line trains the reader to skim the part
  // that occasionally matters.
  const prose = [["user", opts.knobText.user], ["text", opts.knobText.text]]
    .filter(([, v]) => v && v !== "full").map(([n, v]) => `${n}=${v}`);
  if (prose.length) L.push(`# prose: ${prose.join(" ")} (recent ${RECENT_ROUNDS} rounds kept as asked)`);
  if (stats?.rangeNote) L.push(`# range: ${stats.rangeNote} — other turns exist in the session`);
  if (stats?.fitNote) L.push(`# ${stats.fitNote}`);
  return L.join("\n");
}

// ---------------------------------------------------------------------------
// The budget ladder
// ---------------------------------------------------------------------------

/*
 * Ordered degradation. Each step names what it costs in the fit note, because a document
 * that quietly shrank is a document someone will later mistake for the whole exchange.
 * Cumulative: step 4 implies 1-3 already applied.
 *
 * The order is by "least missed by a cold reader", not by bytes saved. Tool results are
 * first because they are the largest single class and the model's *observations*, not its
 * claims; thinking second because it is the draft, and `pi-salvage` exists for the case
 * where the draft is the point; argument values third because the name plus a prefix of the
 * arguments still says what was done to what. Only then does the ladder touch prose, oldest
 * first: the middle of a session keeps its argument at 600-800 chars, and the far past is
 * sketched at 200 — a sketch is still the model's own words, where a summary would be a
 * second document with an author. Nothing is dropped at any tier: a transcript that elides
 * whole turns stops being the record, and the difference is invisible to a reader who
 * wasn't there.
 *
 * A rung lowers *tiers*, in the same vocabulary the flags speak, so the fit note, the header
 * and the command line all describe one thing and a reader can type what the tool did. What
 * a rung never does is touch a dimension the user set: see fitDocument.
 */
const LADDER = [
  { key: "results", applies: (k) => anyCap(k.results), apply: (k) => { k.results = flat(0); },
    note: "tool results dropped" },
  { key: "thinking", applies: (k) => anyCap(k.thinking), apply: (k) => { k.thinking = flat(0); },
    note: "thinking dropped" },
  { key: "args", applies: (k) => lowers(k.args, flat(80)), apply: (k) => { k.args = lower(k.args, flat(80)); },
    note: "argument values capped at 80 chars" },
  { key: "dedup", applies: () => true, apply: (k, st) => { st.dedup = true; },
    note: "repeated identical tool calls collapsed (×N)" },
  { key: "args2", applies: (k) => lowers(k.args, flat(40)), apply: (k) => { k.args = lower(k.args, flat(40)); },
    note: "argument values capped at 40 chars" },
  { key: "user", applies: (k) => lowers(k.user, mono([Infinity, 800, 800])),
    apply: (k) => { k.user = lower(k.user, mono([Infinity, 800, 800])); },
    note: `prompts past the last ${RECENT_ROUNDS} rounds capped at 800 chars` },
  { key: "text", applies: (k) => lowers(k.text, mono([Infinity, 600, 600])),
    apply: (k) => { k.text = lower(k.text, mono([Infinity, 600, 600])); },
    note: `replies past the last ${RECENT_ROUNDS} rounds capped at 600 chars` },
  { key: "far",
    applies: (k) => lowers(k.user, mono([Infinity, Infinity, 200])) || lowers(k.text, mono([Infinity, Infinity, 200])),
    apply: (k) => {
      k.user = lower(k.user, mono([Infinity, Infinity, 200]));
      k.text = lower(k.text, mono([Infinity, Infinity, 200]));
    },
    note: `far past (${FAR_ROUNDS}+ rounds back) sketched at 200 chars` },
];

/**
 * Build the render options for one attempt.
 *
 * Caps are answered per entry at render time — `opts.cap("text", e)` — because a tier is a
 * property of the branch being rendered: on `--branches`, "the last five rounds" means five
 * on *this* branch, not five scattered across tips, and truncating a recent prompt on the
 * live branch is exactly the mistake the recent tier exists to prevent. It also keeps one
 * opts object valid across ladder attempts: the ladder replaces caps, the tier map does not
 * move between them.
 */
function makeOpts(knobs, entries, explicit, state = { dedup: false }) {
  const tier = tierOf(entries);
  return {
    knobs,
    explicit,
    state,
    tier,
    /** How many characters of this dimension, for this entry? Infinity is all of it. */
    cap: (dim, e) => {
      const c = knobs[dim];
      return c === undefined ? Infinity : c[tier(e.id)];
    },
    /** Would any part of this dimension print? For the "where did it go?" notes. */
    capAny: (dim) => (knobs[dim] === undefined ? true : anyCap(knobs[dim])),
  };
}

/**
 * A cap printed in the vocabulary the flags accept: `full`, `none`, a bare number when all
 * three tiers agree, `recent:N` when the past keeps nothing, `N/M/F` when they differ. The
 * `*` marks a dimension the user set and the ladder therefore never touched — the header has
 * to distinguish "the tool chose this" from "you asked for this", because that difference is
 * the explanation of the document's size.
 */
const capText = (c) => {
  const one = (n) => (n === Infinity ? "full" : n === 0 ? "none" : String(n));
  if (c.recent === c.mid && c.mid === c.far) return one(c.recent);
  if (c.mid === 0 && c.far === 0) return `recent:${one(c.recent)}`;
  return `${one(c.recent)}/${one(c.mid)}/${one(c.far)}`;
};
const knobText = (k, explicit, key) => {
  const v = k[key];
  const base = typeof v === "string" ? v : capText(v);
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
  const state = { dedup: false };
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

const WITH_VALUE = new Set(["session", "cwd", "agent-dir", "leaf", "budget", "o", "session-dir",
  "tools", "results", "args", "thinking", "summaries", "user", "text", "turns", "since"]);
const BOOL = new Set(["context", "branches", "all", "last", "help", "transcript", "any-cwd"]);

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
  --tools summary|none|full     tool calls (default: one line each)
  --results CAP  tool output      (default 200)
  --args CAP     argument values  (default 240, payload keys elided)
  --thinking CAP thinking blocks  (default off — the out-loud text is the gist)
  --user CAP   --text CAP   prompt / reply text
  --summaries CAP   compaction summaries (not tierable: a session holds a handful)

  CAP = none | full | head:N | recent:N | N, where a bare N is tiered: N chars through the
  last 5 rounds, and past that whatever the dimension is still worth reading — nothing for
  thinking and tool output, a sketch for prose (800 prompts / 600 replies, then 200), and
  enough to say what was done to what for arguments (120 / 60). head:N is the flat form:
  the same N everywhere, including where it no longer says anything.
  --turns N           render the last N user turns only (a range, not a summary)
                      (--last keeps its pi-ctx meaning: newest session, not N of anything)
  --since WHEN        render from WHEN on: 2026-11-26, 2026-11-26T08:00Z, or -6h / -3d
                      a date-time with no offset is read as your local time

  --session FILE · --cwd DIR · --agent-dir DIR · --last · --leaf ID
  --session-dir DIR (a custom store, pi 1.8.0) · --any-cwd (do not filter it by cwd)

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
    results: parseCap("results", flags.results, DEFAULT_CAPS.results),
    args: parseCap("args", flags.args, DEFAULT_CAPS.args),
    thinking: parseCap("thinking", flags.thinking, DEFAULT_CAPS.thinking),
    summaries: parseCap("summaries", flags.summaries, DEFAULT_CAPS.summaries),
    user: parseCap("user", flags.user, DEFAULT_CAPS.user),
    text: parseCap("text", flags.text, DEFAULT_CAPS.text),
  };
  const explicit = new Set(["tools", "results", "args", "thinking", "summaries", "user", "text"]
    .filter((k) => flags[k] !== undefined));

  // ---- pick the sessions ---------------------------------------------------
  let paths;
  if (flags.all) {
    const { dir, filterCwd } = resolveSessionDir({ cwd, agentDir, flags });
    paths = sessionFiles(dir, filterCwd);
    if (!paths.length) {
      fail(1, filterCwd
        ? `no session files for ${cwd} in ${dir}\n(try --any-cwd to list the whole store, --cwd DIR, or --session FILE)`
        : `no session files in ${dir}\n(try --cwd DIR, --session-dir DIR, or --session FILE)`);
    }
  } else {
    paths = [pickSessionPath({
      session: flags.session, cwd, agentDir, flags,
      honorEnv: !flags.cwd && !flags.last && !flags["session-dir"] && !flags["any-cwd"],
    })];
  }

  // ---- --context needs pi's own projection --------------------------------- 
  let pi = null;
  if (flags.context) {
    const { dist } = findPiDist();
    pi = {
      sm: await importPi(dist, "core/session-manager.js"),
      cp: await importPi(dist, "core/compaction/compaction.js"),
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
        summaries: knobText(knobs, explicit, "summaries"),
        user: knobText(knobs, explicit, "user"), text: knobText(knobs, explicit, "text") };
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
      user: knobText(knobs, explicit, "user"), text: knobText(knobs, explicit, "text"),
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

// Exported for the tests: renderBranch and makeOpts are the internal API a test should build
// rather than hand-roll, and the cap helpers are the semantics worth pinning.
export {
  renderBranch, branchesToRender, docHeader, estTokens, compactArgs, head,
  parseCap, makeOpts, flat, mono, tierOf, capText, RECENT_ROUNDS, FAR_ROUNDS,
};
