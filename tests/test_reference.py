#!/usr/bin/env python3
"""Compare the SQL trees node by node with an independent brute-force implementation.

  tests/test_reference.py [engine ...]        default: all engines found
"""
import argparse, csv, math, random, sys, tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import run_dt


def entropy(c):
    n = sum(c.values())
    return -sum(v / n * math.log2(v / n) for v in c.values())


def reference(rows, features, depth):
    tree = {}

    def grow(p, rs):
        c, best = Counter(r[-1] for r in rs), None
        if len(c) > 1 and p < 2 ** depth:
            for j, f in enumerate(features, 1):
                values = sorted({r[j] for r in rs})
                for a, b in zip(values, values[1:]):
                    g = (a + b) / 2 if (a + b) / 2 > a else b
                    left = Counter(r[-1] for r in rs if r[j] < g)
                    right = c - left
                    e = sum(sum(x.values()) * entropy(x) for x in (left, right)) / len(rs)
                    best = min(best or (9,), (round(e, 9), f, g, j))
        modes = {k for k, v in c.items() if v == max(c.values())}
        tree[p] = (best and best[1], best and best[2], len(rs), modes)
        if best:
            grow(2 * p, [r for r in rs if r[best[3]] < best[2]])
            grow(2 * p + 1, [r for r in rs if r[best[3]] >= best[2]])
    grow(1, rows)
    return tree


def check(engine, name, rows, features, depth, ref, tmp):
    path = Path(tmp) / f"{name}-{depth}.csv"
    args = argparse.Namespace(pgdatabase=run_dt.os.environ.get("PGDATABASE", "postgres"), umbra_threads=int(run_dt.os.environ.get("PARALLEL", 1)))
    tree, pred, _ = run_dt.evaluate(engine, path, features, depth, args)
    assert {n[0] for n in tree} == ref.keys(), "different nodes"
    for p, a, t, n, k in tree:
        ra, rt, rn, modes = ref[p]
        assert a == ra and n == rn and k in modes and (t is None) == (rt is None), (p, a, t, n, k, ref[p])
        assert t is None or abs(t - rt) < 1e-9, (p, t, rt)
    # inference puts every tuple into the leaf where training left it
    def leaf(r):
        p = 1
        while ref[p][0]:
            p = 2 * p + (r[1 + features.index(ref[p][0])] >= ref[p][1])
        return p
    label = {n[0]: n[4] for n in tree}
    assert all(pred[r[0]] == label[leaf(r)] for r in rows) and len(pred) == len(rows), "predictions"


def main():
    cases = []
    for f in ("iris.csv",):
        with open(ROOT / "data" / f, newline="") as g:
            head, *body = [r for r in csv.reader(g) if r]
        rows = [(int(r[0]), *map(float, r[1:-1]), r[-1]) for r in body]
        F = [run_dt.re.sub(r"\W+", "_", h.strip(' "')) for h in head[1:-1]]
        cases += [(f[:-4], rows, F, d) for d in (0, 3, 20)]
    for seed in range(12):
        rnd = random.Random(seed)
        k, v = "ABCD"[:rnd.randint(1, 4)], rnd.choice([3, 10, 1000])
        rows = [(i, *(rnd.randrange(v) / 7 for _ in range(3)), rnd.choice(k)) for i in range(rnd.choice([50, 200, 400]))]
        cases.append((f"random{seed}", rows, ["x", "y", "z"], 20))
    engines = sys.argv[1:] or run_dt.installed()
    with tempfile.TemporaryDirectory() as tmp, ThreadPoolExecutor(3) as pool:
        jobs = []
        for name, rows, F, depth in cases:
            with open(Path(tmp) / f"{name}-{depth}.csv", "w", newline="") as f:
                csv.writer(f).writerows([("ID", *F, "Klasse"), *rows])
            ref = reference(rows, F, depth)
            jobs += [(name, depth, e, pool.submit(check, e, name, rows, F, depth, ref, tmp)) for e in engines]
        failed = 0
        for name, depth, e, job in jobs:
            if job.exception():
                failed += 1
                print(f"FAILED {name} depth {depth} {e}: {job.exception()!r}")
        print(f"{len(jobs) - failed} of {len(jobs)} checks passed ({', '.join(engines)})")
    return int(failed > 0)


if __name__ == "__main__":
    sys.exit(main())
