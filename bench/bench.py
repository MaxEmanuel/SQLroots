#!/usr/bin/env python3
"""Benchmarks; only the time for training is measured, not loading or inference.

  bench/bench.py rows|features|depth|covertype [--covertype covtype.data.gz]

Appends to bench/results/<experiment>.csv: system, x, median seconds, runs, nodes, training accuracy
Needs scikit-learn for the comparison (skipped if missing).
"""
import argparse, csv, gzip, os, random, re, statistics, subprocess, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import run_dt
TIMEOUT, STOP = 60, 15        # per run; a system slower than STOP seconds gets no larger input


def call(cmd, sql, env=None):
    p = subprocess.run(cmd, input=sql, capture_output=True, text=True, timeout=TIMEOUT,
                       env={k: v for k, v in {**os.environ, **(env or {})}.items() if k != "AI_AGENT"})
    text = p.stdout + "\n" + p.stderr
    if p.returncode or re.search(r"(ERROR|FEHLER|Error):", text):
        raise RuntimeError(text.strip()[-150:].replace("\n", " "))
    return text


DUCK = ["duckdb", "-csv", "-noheader", "-bail", ":memory:"]
STATS = ("\nSELECT 'nodes', count(*), sum(CASE WHEN attribut IS NULL THEN 1 ELSE 0 END) FROM baum;\n")


def duck_time(out):
    return sum(float(x) for x in re.findall(r"real (\d+\.\d+)", out))


def nodes(out):
    m = re.search(r"^nodes[, ](\d+)", out, re.M)
    return int(m[1]) if m else ""


def single(engine, path, F, depth, threads=None):
    sql = run_dt.script(engine, path, F, depth)
    head, rest = sql.split("INSERT INTO baum\n")
    train = "INSERT INTO baum\n" + rest.split("SELECT pfad, attribut, grenzwert, anzahl, klasse FROM baum")[0]
    if engine == "duckdb":
        out = call(DUCK, (f"SET threads={threads};\n" if threads else "") + head + ".timer on\n" + train + ".timer off" + STATS)
        return duck_time(out), nodes(out)
    if engine == "postgres":
        train = train.replace("ANALYZE baum;", "\\timing off")
        out = call(["psql", "-X", "-q", "--csv", "-t", "-v", "ON_ERROR_STOP=1", "-d", os.environ.get("PGDATABASE", "postgres")],
                   head + "\\timing on\n" + train + STATS, {"LC_ALL": "C"})
        return float(re.search(r"Time: ([\d.]+) ms", out)[1]) / 1000, nodes(out)
    out = call(["umbrasql", "", "/dev/stdin"], head + train + STATS, {"PARALLEL": "1"})
    info = re.findall(r"execution: \((\S+) min.*?compilation: \((\S+) min", out)[3]
    return float(info[0]) + float(info[1]), nodes(out)


def levelwise(path, F, depth):
    """The body of the recursion as one INSERT per level."""
    sql = run_dt.script("duckdb", path, F, depth)
    head, rest = sql.split("INSERT INTO baum\n")
    pivot = re.search(r"daten_lang\(id, attribut, wert\) AS \(\n(.*?)\n\),", rest, re.S)[1]
    body = rest[rest.index("(WITH aktiv") + 1:rest.index(")\n),\nknoten")]
    final = rest[rest.index("knoten AS ("):].split(";")[0]
    limit = f"WHERE pfad < {2 ** depth} "
    assert limit in body
    s = head + ".timer on\nCREATE TABLE daten_lang(id, attribut, wert) AS " + pivot + ";\n"
    s += ("CREATE TABLE rek AS SELECT 1::BIGINT AS pfad, ID AS id, Klasse AS klasse, NULL::TEXT AS attribut,"
          " NULL::DOUBLE AS grenzwert FROM Daten;\n")
    for d in range(depth):
        s += "INSERT INTO rek " + body.replace(limit, f"WHERE pfad >= {2 ** d} AND pfad < {2 ** (d + 1)} ") + ";\n"
    out = call(DUCK, s + "INSERT INTO baum WITH " + final + ";\n.timer off" + STATS)
    return duck_time(out), nodes(out)


def sklearn(path, F, depth):
    import numpy as np
    from sklearn.tree import DecisionTreeClassifier
    with open(path) as f:
        rows = list(csv.reader(f))[1:]
    X = np.array([r[1:-1] for r in rows], dtype=float)
    y = np.array([r[-1] for r in rows])
    t = time.perf_counter()
    m = DecisionTreeClassifier(criterion="entropy", max_depth=depth, random_state=0).fit(X, y)
    t = time.perf_counter() - t
    sklearn.accuracy = m.score(X, y)
    return t, m.tree_.node_count


SYSTEMS = {
    "single-duckdb": lambda *a: single("duckdb", *a),
    "single-duckdb-1thread": lambda *a: single("duckdb", *a, threads=1),
    "single-postgres": lambda *a: single("postgres", *a),
    "single-umbra-1thread": lambda *a: single("umbra", *a),
    "levelwise-duckdb": levelwise,
    "sklearn": sklearn,
}


def write(path, F, rows):
    with open(path, "w") as f:
        f.write("ID," + ",".join(F) + ",Klasse\n")
        f.writelines(f"{i}," + ",".join(map(str, r)) + "\n" for i, r in enumerate(rows))


def synthetic(n, d):
    """Class A iff x0 + x1 > 1, 5 % label noise; the other features are noise."""
    rnd = random.Random(42)
    for _ in range(n):
        x = [rnd.random() for _ in range(d)]
        yield (*x, "A" if (x[0] + x[1] > 1) ^ (rnd.random() < .05) else "B")


def experiment(name, points, systems):
    """points: (x, number of features, depth, function returning rows)"""
    out = ROOT / "bench/results"
    out.mkdir(exist_ok=True)
    active = list(systems)
    with open(out / f"{name}.csv", "w", newline="") as f, tempfile.TemporaryDirectory() as tmp:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["system", name, "seconds", "runs", "nodes", "accuracy"])
        for x, d, depth, rows in points:
            F = [f"x{i}" for i in range(d)]
            path = Path(tmp) / "in.csv"
            write(path, F, rows())
            for s in list(active):
                times, n, acc = [], "", ""
                try:
                    while len(times) < 3 and sum(times) < STOP:
                        t, n = SYSTEMS[s](path, F, depth)
                        times.append(t)
                    if s == "sklearn":
                        acc = f"{sklearn.accuracy:.4f}"
                    elif name == "covertype" and s == "single-duckdb":
                        _, pred, _ = run_dt.run("duckdb", run_dt.script("duckdb", path, F, depth), argparse.Namespace(pgdatabase="", umbra_threads=1))
                        with open(path) as g:
                            truth = [r[-1] for r in csv.reader(g)][1:]
                        acc = f"{sum(pred[i] == t for i, t in enumerate(truth)) / len(truth):.4f}"
                    sec = f"{statistics.median(times):.4f}"
                except (RuntimeError, subprocess.TimeoutExpired) as e:
                    sec = "timeout" if isinstance(e, subprocess.TimeoutExpired) else "failed"
                    print("   ", s, x, str(e)[-150:])
                w.writerow([s, x, sec, len(times), n, acc])
                f.flush()
                print(name, x, s, sec, n, acc, flush=True)
                if not times or statistics.median(times) > STOP or len(sec) and sec[0] in "tf":
                    active.remove(s)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("experiment", choices=("rows", "features", "depth", "covertype"))
    ap.add_argument("--covertype", type=Path)
    a = ap.parse_args()
    global TIMEOUT
    if a.experiment == "covertype":
        TIMEOUT = 240                  # the full data set takes longer
    S = list(SYSTEMS)
    if a.experiment == "rows":
        experiment("rows", [(n, 2, 10, lambda n=n: synthetic(n, 2)) for n in
                            (1000, 3000, 10000, 30000, 100000, 300000, 1000000)], S)
    elif a.experiment == "features":
        experiment("features", [(d, d, 10, lambda d=d: synthetic(20000, d)) for d in (2, 4, 8, 16, 32)], S)
    elif a.experiment == "depth":
        experiment("depth", [(k, 2, k, lambda: synthetic(100000, 2)) for k in (1, 2, 4, 6, 8, 10, 12, 16, 20)],
                   ["single-duckdb", "levelwise-duckdb", "sklearn"])
    else:
        with gzip.open(a.covertype, "rt") as f:
            data = [r[:10] + r[-1:] for r in csv.reader(f)]
        random.Random(42).shuffle(data)
        experiment("covertype", [(n, 10, 10, lambda n=n: data[:n]) for n in (10000, 50000, 100000, len(data))],
                   ["single-duckdb", "single-postgres", "levelwise-duckdb", "sklearn"])


if __name__ == "__main__":
    main()
