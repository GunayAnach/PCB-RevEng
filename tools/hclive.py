#!/usr/bin/env python3
"""Drive a WorkBenchy live room as the "Hermes AI" editor (stdlib only).

  tools/hclive.py rooms
  tools/hclive.py summary  [--room bench]
  tools/hclive.py ops ops.json [--room bench] [--note "why"]     # file: list of ops or {"ops":[…],"note":…}
  tools/hclive.py op '{"op":"set","ref":"R3","value":"10k"}' [--room bench]
  tools/hclive.py say "text" [--room bench]

The page that HOSTS the room executes the ops (see js/hc-live.js for the op list);
each command is one undo step on the host and syncs to every device in the room.
"""
import argparse
import json
import os
import ssl
import sys
import urllib.error
import urllib.request

BASE = os.environ.get("PCBREVENG_URL", "https://localhost:8443")
CTX = ssl._create_unverified_context()   # the container's self-signed cert


def call(path, body=None):
    req = urllib.request.Request(BASE + path, method="POST" if body is not None else "GET",
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=180) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        sys.exit(f"HTTP {e.code}: {e.read().decode()[:300]}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["rooms", "summary", "ops", "op", "say"])
    ap.add_argument("arg", nargs="?")
    ap.add_argument("--room", default=os.environ.get("PCBREVENG_ROOM", "bench"))
    ap.add_argument("--note", default="")
    a = ap.parse_args()
    if a.cmd == "rooms":
        print(json.dumps(call("/api/live"), indent=1)); return
    if a.cmd == "summary":
        ops, note = [{"op": "summary"}], ""
    elif a.cmd == "say":
        ops, note = [{"op": "chat", "text": a.arg}], ""
    elif a.cmd == "op":
        ops, note = [json.loads(a.arg)], a.note
    else:
        d = json.load(open(a.arg))
        ops, note = (d, a.note) if isinstance(d, list) else (d["ops"], a.note or d.get("note", ""))
    res = call(f"/api/live/{a.room}/cmd", {"ops": ops, "note": note})
    if a.cmd == "summary":
        print(json.dumps(res["results"][0]["result"], indent=1)); return
    bad = 0
    for r in res["results"]:
        bad += not r["ok"]
        print(("OK  " if r["ok"] else "ERR ") + r["op"] + " " + (json.dumps(r.get("result")) if r["ok"] else r["error"])[:300])
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
