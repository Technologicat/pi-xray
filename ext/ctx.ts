/**
 * `/ctx` — the context readout from inside pi.
 *
 * ## Why an extension at all, when `pi-ctx` exists
 *
 * The CLI reads the session file, which costs it two things: a round in flight is
 * invisible (nothing has been written yet for the messages pi is already carrying), and
 * the leaf has to be inferred from file order rather than asked. An extension is in the
 * process that owns both answers, so `/ctx` reports the state pi is acting on *now* —
 * mid-turn, after a `--thinking` switch, after a model switch, after compaction.
 *
 * ## The two halves, and which one this reuses
 *
 * It reuses pi's **number** and pi's **projection**, and nothing else:
 *
 * - `ctx.getContextUsage()` is the value pi's own compaction check works from — last
 *   round's provider usage plus pi's estimate of the messages that followed it, computed
 *   over `buildSessionProjection()` and honest about the case where compaction has just
 *   happened and no round has answered since (`tokens: null`). Recomputing that here would
 *   be the mistake this repo was built to avoid: a plausible second opinion, trusted
 *   exactly as much as the real thing and wrong in ways nobody can see.
 * - What pi does *not* provide is the threshold and the verdict. `window − reserveTokens`
 *   is a two-line calculation, but the bands around it — OK / NEAR / OVER THRESHOLD /
 *   STUCK — and the advice attached to each are the part worth having identical between
 *   `/ctx` and `pi-ctx`, because a user who sees two vocabularies for one state stops
 *   trusting both. So `statusOf` comes from `lib/context.mjs` and the formatting from
 *   `lib/format.mjs`, and the two tools differ only in where the number came from.
 *
 * The invariant that keeps that safe inside a running pi: **this file imports nothing from
 * pi's package at runtime.** The type import below is erased, and `lib/context.mjs`'s own
 * pi import is lazy — so nothing here can load a second copy of pi's module graph beside
 * the one pi is running. Two copies of `calculateContextTokens` in one process is the kind
 * of bug that shows up as a disagreement between two tools that supposedly share a
 * function.
 *
 * ## Install
 *
 *     ln -s ~/Documents/koodit/pi-xray/ext/ctx.ts ~/.pi/agent/extensions/ctx.ts
 *
 * Node resolves a symlinked module by its real path, so `../lib/format.mjs` lands in the
 * repo rather than in `~/.pi/agent/lib`. If a loader ever resolves the link literally, the
 * symptom is ERR_MODULE_NOT_FOUND at load and the fix is one absolute file URL here, not a
 * restructuring.
 */

// Type-only, and therefore erased: no runtime dependency on pi's package. See the header.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { fmt, pct, bar } from "../lib/format.mjs";
import { statusOf, COMPACTION_DEFAULTS } from "../lib/context.mjs";

/**
 * pi's effective settings, narrowed to what the threshold needs.
 *
 * `pi.getSettings()` returns the merged, override-applied copy — which is why the readout
 * uses it instead of reading `settings.json` off disk: a `--reserve-tokens` override or a
 * per-model compaction block would be invisible to a file read, and the threshold is the
 * one number in this display that a user acts on.
 */
export function settingsFor(raw: any): { enabled: boolean; reserveTokens: number } {
  const c = raw?.compaction ?? {};
  return {
    enabled: c.enabled !== undefined ? !!c.enabled : COMPACTION_DEFAULTS.enabled,
    reserveTokens: Number.isFinite(c.reserveTokens)
      ? Number(c.reserveTokens)
      : COMPACTION_DEFAULTS.reserveTokens,
  };
}

/**
 * The document `/ctx` prints. Pure, so the test suite can drive it with a fake ctx and
 * check the arithmetic — including the null case, which is the one that would otherwise be
 * "0 tokens" and read as an empty session rather than an unknown one.
 */
export function renderUsage(
  usage: { tokens: number | null; contextWindow: number; percent: number | null },
  settings: { enabled: boolean; reserveTokens: number },
  model: { provider?: string; id?: string; contextWindow?: number },
  thinkingLevel?: string,
): { text: string; level: "info" | "warning" } {
  const head = `${model?.provider ?? "?"}/${model?.id ?? "?"}`
    + (thinkingLevel ? ` · thinking=${thinkingLevel}` : "");

  // pi says so explicitly when it cannot know: after a compaction, the only usage on the
  // branch describes the *pre*-compaction context. "unknown" is the honest display, and
  // "0" is a lie that happens to look like good news.
  if (usage.tokens == null) {
    return {
      text: `${head}\ncontext size unknown — a compaction is the newest entry on this branch,`
        + ` and no round has answered since it, so only the next response will say what it costs.`
        + ` The next round starts from ${fmt(settings.reserveTokens)} tokens of reserve, not from this display.`,
      level: "warning",
    };
  }

  const window = usage.contextWindow || model?.contextWindow || 0;
  if (!window) {
    return { text: `${head}\nno context window on the active model — nothing to measure against.`, level: "warning" };
  }

  const threshold = window - settings.reserveTokens;
  const status = statusOf(usage.tokens, window, settings, {});
  const lines = [
    head,
    `${fmt(usage.tokens)} tokens  ${bar(usage.tokens / window)}  ${pct(100 * usage.tokens / window)} of window`,
    `threshold ${fmt(threshold)} (window ${fmt(window)} − reserve ${fmt(settings.reserveTokens)})`
      + ` · headroom ${fmt(threshold - usage.tokens)}`
      + ` · ${pct(100 * usage.tokens / threshold)} of threshold`,
    status.label + (status.note ? ` — ${status.note}` : ""),
    `pi's own accounting: last round's usage, plus its estimate of the messages after it.`,
  ];
  return { text: lines.join("\n"), level: status.tone === "ok" ? "info" : "warning" };
}

export default function register(pi: ExtensionAPI): void {
  pi.registerCommand("ctx", {
    description: "Context usage now: tokens, threshold, headroom, and what pi will do about it",
    handler: async (_args: string, ctx: ExtensionContext) => {
      const usage = ctx.getContextUsage();
      if (!usage) {
        ctx.ui.notify("ctx: no active model with a context window — nothing to report", "warning");
        return;
      }
      const { text, level } = renderUsage(usage, settingsFor(pi.getSettings()),
        ctx.model ?? {}, ctx.thinkingLevel);
      ctx.ui.notify(text, level);
    },
  });
}
