#!/usr/bin/env python3
"""Recover the content of killed pi turns (thinking + text) from a session file.

When a turn is cut by the per-turn output limit (or aborted), the partial
assistant message is persisted in the session JSONL with everything that had
streamed so far — including the full `thinking` block, which lives under the
block's `thinking` key (not `text`). This tool recovers a killed turn's work
product instead of re-deriving it.

Usage:
  recover-thinking [--session FILE] [--json] [ID ...]

No IDs: LIST mode — one line per killed turn (id, time, stop reason,
thinking/text size), newest first.  With IDs: DUMP mode — the thinking and
text of those turns (exact id or unique prefix).

--session FILE: session .jsonl (default: the newest session of the current
working directory, ~/.pi/agent/sessions/--<cwd with /, \\, : replaced by
-->-->).  Killed = an assistant message with stopReason "length" (output
limit), "aborted", or "error".  --json: list mode prints one JSON object per
line.

Exit codes: 0 = success, 1 = no killed turns / unknown id.
"""
import argparse
import json
import os
import sys

KILLED = ("length", "aborted", "error")


def session_dir_for(cwd):
    rel = cwd.lstrip("/").replace("/", "-").replace("\\", "-").replace(":", "-")
    return os.path.expanduser(f"~/.pi/agent/sessions/--{rel}--")


def newest_session(directory):
    entries = [e for e in os.listdir(directory) if e.endswith(".jsonl")]
    if not entries:
        sys.exit(f"no .jsonl session files in {directory}")
    entries.sort(key=lambda e: os.path.getmtime(os.path.join(directory, e)), reverse=True)
    return os.path.join(directory, entries[0])


def load_killed(path):
    """Killed assistant turns, newest first."""
    killed = []
    for line in open(path):
        line = line.strip()
        if not line:
            continue
        try:
            e = json.loads(line)
        except json.JSONDecodeError:
            continue
        m = e.get("message") or {}
        if e.get("type") != "message" or m.get("role") != "assistant":
            continue
        if m.get("stopReason") not in KILLED:
            continue
        killed.append((e, m))
    killed.reverse()
    return killed


def sizes(m):
    thinking = text = 0
    for b in m.get("content") or []:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "thinking":
            thinking += len(b.get("thinking") or "")
        elif b.get("type") == "text":
            text += len(b.get("text") or "")
    return thinking, text


def dump(e, m):
    print(f"=== killed turn {e.get('id')} {e.get('timestamp')} stop={m.get('stopReason')} ===")
    for b in m.get("content") or []:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "thinking" and b.get("thinking"):
            print(f"--- thinking ({len(b['thinking'])} chars) ---")
            print(b["thinking"])
        elif b.get("type") == "text" and b.get("text"):
            print(f"--- text ({len(b['text'])} chars) ---")
            print(b["text"])


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Recover the thinking/text of killed pi turns from a session file.")
    ap.add_argument("ids", nargs="*",
                    help="killed-turn ids to dump (exact or unique prefix; "
                         "default: list and exit)")
    ap.add_argument("--session",
                    help="session .jsonl (default: newest of the current directory)")
    ap.add_argument("--json", action="store_true",
                    help="list mode: one JSON object per line")
    args = ap.parse_args(argv)
    path = args.session or newest_session(session_dir_for(os.getcwd()))

    killed = load_killed(path)
    if not killed:
        print(f"no killed turns in {path}", file=sys.stderr)
        return 1
    by_id = {e.get("id"): (e, m) for e, m in killed}

    if args.ids:
        for arg in args.ids:
            hit = by_id.get(arg)
            if hit is None:
                matches = [k for k in by_id if k.startswith(arg)]
                if len(matches) != 1:
                    sys.exit(f"{'ambiguous' if matches else 'no match'} id "
                             f"{arg!r}; killed-turn ids: {', '.join(by_id)}")
                hit = by_id[matches[0]]
            dump(*hit)
        return 0

    if args.json:
        for e, m in killed:
            thinking, text = sizes(m)
            print(json.dumps({"id": e.get("id"), "timestamp": e.get("timestamp"),
                               "stop": m.get("stopReason"),
                               "thinking": thinking, "text": text}))
        return 0

    print(f"session: {path}")
    print(f"  {'id':<10} {'time (UTC)':<19} {'stop':<8} {'thinking':>9} {'text':>8}")
    for e, m in killed:
        thinking, text = sizes(m)
        t = str(e.get("timestamp"))[:19].replace("T", " ")
        print(f"  {str(e.get('id')):<10} {t:<19} {str(m.get('stopReason')):<8} "
              f"{thinking:>9} {text:>8}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
