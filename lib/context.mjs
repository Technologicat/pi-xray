/**
 * lib/context.mjs — the token accounting: what pi thinks its context costs.
 *
 * The fidelity rule this module exists to enforce: **import pi's numbers, never
 * reimplement them.** The value shown to a human must be the value pi acts on when
 * it decides to compact, or the readout is a plausible second opinion — trusted
 * exactly as much as the real thing and wrong in ways nobody can see. So
 * `computeUsage` drives pi's own `calculateContextTokens` /
 * `estimateContextTokens` / `estimateProjectedContextTokens` through the same
 * cascade `agent-session.js` uses, and reports *which* branch of that cascade
 * produced the number: a readout that cannot say how it got its number is not
 * debuggable on the day it and pi disagree.
 *
 * Also here: the compaction threshold (pi's defaults plus its per-model override),
 * model metadata (context window, output cap) through pi's ModelRuntime with a
 * models.json fallback, the shape breakdown, the growth statistics, and `statusOf`
 * — the one place that turns a number into advice, including the STUCK verdict for
 * a session whose compaction failed and left no trace.
 *
 * Imports are one-directional: `format` for two pure helpers, `session` for the
 * branch walk. Never the CLI, and no `process.exit` anywhere in this file.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { branchOf, importPi } from "./session.mjs";
import { durationSince, safeJson } from "./format.mjs";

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

/**
 * pi's contextTokens for one branch, via the same cascade agent-session.js uses.
 *
 * Returns the number plus provenance, because a readout that cannot say how it
 * got its number is not debuggable when it and pi disagree.
 *
 * Scope note for whoever adds a cost column (pi 1.8.0 made this worth writing down):
 * `pi.appendUsage()` lets an extension record usage the session's messages do not carry —
 * a subagent's, for instance. pi's footer and session stats count those records; this
 * function deliberately does not, because they are not part of *this* context and the
 * readout's whole claim is "what pi thinks this conversation costs". So a future cost
 * figure computed by summing message usage will legitimately disagree with pi's footer,
 * and the disagreement needs stating in the same line as the number rather than being
 * smoothed over.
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
    _runtimePromise = importPi(piDist, "core/model-runtime.js")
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

/** Timestamp of the last completed round on the branch (for staleness). */
function lastRoundAt(usage) {
  const m = usage.usageRound;
  return m?.timestamp ?? null;
}

// ============================================================================
// Public surface
// ============================================================================
//
// `entriesOn`, `medianOf` and `estimateTokensLocal` are exported for the test
// suite: each pins a piece of the cascade or of the estimate that is otherwise
// only visible through a total, and a total is the worst place to look for a
// mistake of that size.

export {
  COMPACTION_DEFAULTS, compactionSettings,
  computeUsage, entriesOn, growthStats, medianOf,
  breakdown, estimateTokensLocal,
  contextWindowFromModelsJson, sharedRuntime, modelMeta,
  statusOf, lastRoundAt,
};
