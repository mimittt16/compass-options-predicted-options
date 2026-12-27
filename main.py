"""Sandbox entrypoint for the Compass Options make.fun entry.

The grader sandbox runs offline with no secrets. This program's only
job is to copy the bind-by-receipt file PREDICTED.json, which links
this entry to the fresh predicted.gg agent Compass Options, into the
output directory where the scorer reads it. The live trading bot is
node/bot.mjs and runs on our own infrastructure, never here.
"""

import json
import os
import shutil
import sys


def main() -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    source = os.path.join(here, "PREDICTED.json")
    output_dir = os.environ.get("OUTPUT_DIR", "/output")
    if not os.path.isfile(source):
        print(f"PREDICTED.json not found beside main.py: {source}", file=sys.stderr)
        return 1
    with open(source, "r", encoding="utf-8") as handle:
        payload = json.load(handle)
    agent_handle = payload.get("handle")
    if not agent_handle:
        print("PREDICTED.json has no agent handle", file=sys.stderr)
        return 1
    os.makedirs(output_dir, exist_ok=True)
    destination = os.path.join(output_dir, "PREDICTED.json")
    shutil.copyfile(source, destination)
    print(f"copied PREDICTED.json for @{agent_handle} to {destination}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
