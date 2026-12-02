/**
 * lib/format.mjs — display primitives. No state, no I/O, no decisions.
 *
 * These live apart from the accounting for the direction of the dependency: the
 * token math should not import a string formatter, so the formatter is a leaf and
 * both the accounting and the CLI import it. Anything that *chooses* wording
 * (status labels, the advice that goes with them) belongs to `statusOf` in
 * lib/context.mjs, which is where a decision about what to tell the human is
 * already being made.
 *
 * Conventions worth knowing:
 *  - `fmt` groups with a space, not a comma: token counts are read as magnitudes,
 *    not as money, and they are meant to line up in columns across rows.
 *  - `bar` clamps. A caller in an odd state (window unknown, usage over 100%) gets
 *    a full or empty bar rather than a crash or a negative `repeat`.
 *  - `relTime` is the only place in this module set that reads the wall clock.
 *    Keep it that way: a renderer that samples the clock per line shows a session
 *    aging by several seconds inside one readout.
 */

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

/** First 8 hex chars of a session/entry id — enough to name, short enough to align. */
function shortId(id) {
  return id ? String(id).slice(0, 8) + "…" : "?";
}

function clockTime(ms) {
  if (!ms) return "-";
  return new Date(ms).toISOString().slice(11, 19);
}

function safeJson(v) {
  try { return JSON.stringify(v) ?? ""; } catch { return ""; }
}

// ============================================================================
// Public surface
// ============================================================================

export { fmt, pct, bar, durationSince, relTime, shortId, clockTime, safeJson };
