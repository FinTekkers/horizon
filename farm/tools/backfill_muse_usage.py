"""HZ-1047: the farm half of the one-off Muse usage backfill.

Muse runs recorded no tokens before HZ-1047, but the Muse CLI kept each model
call's usage in its own session logs (docs/providers/muse-code.md, "session
usage log"). This reads every log under FARM_MUSE_SESSIONS_DIR and writes one
JSON line per run whose usage is known:

    {"command_id", "input_tokens", "output_tokens", "cache_read_tokens",
     "cache_write_tokens", "num_turns"}

It never writes a cost: Muse publishes no price. The logs are opened
read-only and only numbers and run ids are copied out of them. The farm and
the server can run on different hosts, so the server half applies the file:

    python -m farm.tools.backfill_muse_usage -o usage.jsonl
    node server/scripts/backfill-muse-usage.mjs --from usage.jsonl --dry-run

Logs Muse already deleted or rotated cannot be read; those runs stay empty.
"""

import argparse
import json
import sys
from pathlib import Path

from .. import config
from ..providers.muse_usage import usage_by_run

FIGURES = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")


def session_logs(root: Path) -> list[Path]:
    """Every session log under the sessions folder: <YYYY>/<MM>/<DD>/<id>/session.jsonl."""
    return sorted(path for path in root.glob("*/*/*/*/session.jsonl") if path.is_file())


def backfill(root: Path, out) -> dict:
    """Writes one line per run with known usage to `out`; returns the counts."""
    counts = {"logs": 0, "runs": 0, "skipped": 0}
    for path in session_logs(root):
        counts["logs"] += 1
        for run_id, (usage, num_turns) in sorted(usage_by_run(path).items()):
            if usage is None:
                counts["skipped"] += 1
                continue
            line = {"command_id": run_id, **{key: usage[key] for key in FIGURES}, "num_turns": num_turns}
            out.write(json.dumps(line) + "\n")
            counts["runs"] += 1
    return counts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("-o", "--output", required=True, help="where to write usage.jsonl")
    parser.add_argument("--sessions-dir", help="Muse's sessions folder (default: FARM_MUSE_SESSIONS_DIR)")
    args = parser.parse_args(argv)
    root = Path(args.sessions_dir) if args.sessions_dir else config.muse_sessions_dir()
    with open(args.output, "w") as out:
        counts = backfill(root, out)
    print(json.dumps(counts), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
