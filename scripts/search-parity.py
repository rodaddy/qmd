#!/usr/bin/env python3
"""Compare two `qmd search -n N --json` outputs, tie-aware (runbook 0001, step 7).

  search-parity.py [-n N] OLD.json NEW.json

A hit is (docid, file without its ?index= suffix), scored at 2 decimals as
qmd prints it. Hits with one score form a tie group; a group is compared as a
set, so order inside it never matters. Only the lowest group of a full page
(N hits, the -n cut) may differ, and only by hits of exactly that score:
ties beyond the cut come back in any order. Any other missing or extra hit,
or any score change, fails.

Prints PARITY_SAME, PARITY_TIES (order differs inside a group) or PARITY_CUT
(a tie split at the -n cut), else PARITY_DIFF with the differing hits.
Exit: 0 pass, 1 fail, 2 bad usage, 3 unreadable input.
"""
import argparse
import json
import re
import sys
from collections import Counter


def load(path):
    hits = json.load(open(path))
    return [(round(h["score"], 2), h["docid"], re.sub(r"\?index=.*$", "", h["file"])) for h in hits]


def groups(hits):
    out = {}
    for score, docid, file in hits:
        out.setdefault(score, Counter())[(docid, file)] += 1
    return out


def compare(old, new, n):
    if old == new:
        return "PARITY_SAME", []
    go, gn = groups(old), groups(new)
    cut = None
    if len(old) == len(new) == n and old[-1][0] == new[-1][0]:
        cut = old[-1][0]
    bad = []
    for score in sorted(set(go) | set(gn), reverse=True):
        a, b = go.get(score, Counter()), gn.get(score, Counter())
        if score == cut:
            if sum(a.values()) != sum(b.values()):
                bad.append((score, "cut group size", sum(a.values()), sum(b.values())))
            continue
        for hit in sorted((a - b).keys()):
            bad.append((score, "old-only", *hit))
        for hit in sorted((b - a).keys()):
            bad.append((score, "new-only", *hit))
    if bad:
        return "PARITY_DIFF", bad
    if cut is not None and go[cut] != gn[cut]:
        return "PARITY_CUT", []
    return "PARITY_TIES", []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-n", type=int, default=10)
    ap.add_argument("old")
    ap.add_argument("new")
    a = ap.parse_args()
    try:
        old, new = load(a.old), load(a.new)
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(f"PARITY_ERROR {e}")
        return 3
    verdict, bad = compare(old, new, a.n)
    print(f"{verdict} {a.new} ({len(old)}/{len(new)} hits)")
    for b in bad:
        print("   ", *b)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
