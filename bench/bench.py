#!/usr/bin/env python3
"""Benchmarks; only the time for training is measured, not loading or inference.

  bench/bench.py rows|features|depth|covertype [--covertype covtype.data.gz] [--systems ...] [--out DIR]

Writes DIR/<experiment>.csv: system, x, median seconds, runs, nodes, training accuracy, seconds of compilation
(part of the time; only some systems report it). Commands of the systems: see run_dt.py.
With LINGODB_EXTENDED=1 or TARDISDB_EXTENDED=1 (dialects.py), the system gets the unchanged query and is
called lingodb-extended or tardisdb-extended.
Environment: CPUS, the cores to use, e.g. 2-17 (default: all). A run counts only if they are idle before and
after it. DuckDB, Umbra, TardisDB and LingoDB get one thread per core. Needs scikit-learn for the comparison.
"""
import argparse, csv, gzip, os, random, re, statistics, subprocess, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import run_dt
TIMEOUT, STOP = 60, 15        # per run; a system slower than STOP seconds gets no larger input


CORES = sorted(os.sched_getaffinity(0))
if os.environ.get("CPUS"):
    CORES = [c for part in os.environ["CPUS"].split(",") for lo, _, hi in [part.partition("-")] for c in range(int(lo), int(hi or lo) + 1)]
    os.sched_setaffinity(0, CORES)
THREADS = len(CORES)
COMPILE = {}                  # system -> seconds of its last run


def call(cmd, sql, env=None):
    return run_dt.shell(cmd, sql, env, TIMEOUT, both=True)


def busy(seconds=0.5):
    """Mean number of busy cores among CORES (hardware threads of the same cores included)."""
    siblings = set()
    for c in CORES:
        text = Path(f"/sys/devices/system/cpu/cpu{c}/topology/thread_siblings_list").read_text()
        siblings |= {int(x) for x in re.findall(r"\d+", text)}

    def idle():
        t = {}
        for line in open("/proc/stat"):
            f = line.split()
            if f[0][:3] == "cpu" and f[0][3:].isdigit() and int(f[0][3:]) in siblings:
                t[f[0]] = (int(f[4]) + int(f[5]), sum(map(int, f[1:9])))
        return t
    x = idle(); time.sleep(seconds); y = idle()
    return sum(1 - (y[c][0] - x[c][0]) / max(1, y[c][1] - x[c][1]) for c in x)


def gpu_busy():
    p = subprocess.run(["nvidia-smi", "--query-compute-apps=pid", "--format=csv,noheader"], capture_output=True, text=True)
    return bool(p.stdout.strip())


def quiet(gpu, wait=1800):
    end = time.time() + wait
    while busy() > 1.5 or gpu and gpu_busy():
        if time.time() > end:
            raise SystemExit("the machine does not get idle")
        time.sleep(2)


def measure(system, path, F, depth):
    """One run on an idle machine: seconds, nodes."""
    gpu = system == "codegeneral"
    for _ in range(20):
        quiet(gpu)
        result = SYSTEMS[system](path, F, depth)
        if busy() <= 1.5 and not (gpu and gpu_busy()):
            return result
        print("    disturbed, again:", system, flush=True)
    raise SystemExit("the machine does not get idle")


DUCK = run_dt.COMMAND["duckdb"] + ["-csv", "-noheader", "-bail", ":memory:"]
STATS = ("\nSELECT 'nodes', count(*), sum(CASE WHEN attribut IS NULL THEN 1 ELSE 0 END) FROM baum;\n")


def duck_time(out):
    return sum(float(x) for x in re.findall(r"real (\d+\.\d+)", out))


def nodes(out):
    m = re.search(r"^nodes\s*[,\s]\s*(\d+)", out, re.M)
    return int(m[1]) if m else ""


def single(engine, path, F, depth, threads=None):
    threads = threads or THREADS
    if engine in run_dt.TRAIN_ONLY:
        tree, seconds = run_dt.run_train_only(engine, path, F, depth, {"LINGODB_PARALLELISM": str(threads)}, TIMEOUT)
        COMPILE[engine] = run_dt.run_train_only.compile
        return seconds, len(tree)
    sql = run_dt.script(engine, path, F, depth)
    head, rest = sql.split("INSERT INTO baum\n")
    train = "INSERT INTO baum\n" + rest.split("SELECT pfad, attribut, grenzwert, anzahl, klasse FROM baum")[0]
    if engine == "duckdb":
        out = call(DUCK, f"SET threads={threads};\n" + head + ".timer on\n" + train + ".timer off" + STATS)
        return duck_time(out), nodes(out)
    if engine == "postgres":
        train = train.replace("ANALYZE baum;", "\\timing off")
        out = call(run_dt.COMMAND["postgres"] + ["-X", "-q", "--csv", "-t", "-v", "ON_ERROR_STOP=1", "-d", os.environ.get("PGDATABASE", "postgres")],
                   head + "\\timing on\n" + train + STATS, {"LC_ALL": "C"})
        return float(re.search(r"Time: ([\d.]+) ms", out)[1]) / 1000, nodes(out)
    # the time of the fourth statement: "exec: 1.2 s, comp: 0.1 s", in builds of 2021 "execution: (1.2 min, ... compilation: (0.1 min, ..."
    out = call(run_dt.COMMAND["umbra"] + ["", "/dev/stdin"], head + train + STATS, {"PARALLEL": str(threads)})
    execution, compilation = map(float, re.findall(r"exec(?:ution)?: \(?(\S+) .*?comp(?:ilation)?: \(?(\S+) ", out)[3])
    COMPILE["umbra" if threads > 1 else "umbra-1thread"] = compilation
    return execution + compilation, nodes(out)


def levelwise(path, F, depth):
    """The body of the recursion as one INSERT per level."""
    sql = run_dt.script("duckdb", path, F, depth)
    head, rest = sql.split("INSERT INTO baum\n")
    pivot = re.search(r"daten_lang\(id, attribut, wert\) AS \(\n(.*?)\n\),", rest, re.S)[1]
    body = rest[rest.index("(WITH aktiv") + 1:rest.index(")\n),\nknoten")]
    final = rest[rest.index("knoten AS ("):].split(";")[0]
    limit = f"WHERE pfad < {2 ** depth} "
    assert limit in body
    s = f"SET threads={THREADS};\n" + head + ".timer on\nCREATE TABLE daten_lang(id, attribut, wert) AS " + pivot + ";\n"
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
    "single-umbra": lambda *a: single("umbra", *a),
    "single-umbra-1thread": lambda *a: single("umbra", *a, threads=1),
    "tardisdb": lambda *a: single("tardisdb", *a),
    "lingodb": lambda *a: single("lingodb", *a),
    "codegeneral": lambda *a: single("codegeneral", *a),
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


def experiment(name, points, systems, out):
    """points: (x, number of features, depth, function returning rows)"""
    out.mkdir(parents=True, exist_ok=True)
    active = list(systems)
    with open(out / f"{name}.csv", "w", newline="") as f, tempfile.TemporaryDirectory() as tmp:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["system", name, "seconds", "runs", "nodes", "accuracy", "compile"])
        for x, d, depth, rows in points:
            F = [f"x{i}" for i in range(d)]
            path = Path(tmp) / "in.csv"
            write(path, F, rows())
            for s in list(active):
                times, comp, n, acc, sec = [], [], "", "", "failed"
                try:
                    while len(times) < 3 and sum(times) < STOP:
                        t, n = measure(s, path, F, depth)
                        times.append(t)
                        comp.append(COMPILE.get(s.replace("single-", ""), 0))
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
                    print("   ", s, x, str(e)[-300:])
                label = s + "-extended" if s in ("lingodb", "tardisdb") and os.environ.get(s.upper() + "_EXTENDED") else s
                w.writerow([label, x, sec, len(times), n, acc, f"{statistics.median(comp):.4f}" if any(comp) else ""])
                f.flush()
                print(name, x, s, sec, n, acc, flush=True)
                if sec in ("timeout", "failed") or statistics.median(times) > STOP:
                    active.remove(s)


def main():
    global TIMEOUT
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("experiment", choices=("rows", "features", "depth", "covertype"))
    ap.add_argument("--covertype", type=Path)
    ap.add_argument("--systems", nargs="+", choices=SYSTEMS, default=list(SYSTEMS))
    ap.add_argument("--out", type=Path, default=ROOT / "bench/results")
    a = ap.parse_args()
    if a.experiment == "covertype":
        TIMEOUT = 240                  # the full data set takes longer
    if a.experiment == "rows":
        points = [(n, 2, 10, lambda n=n: synthetic(n, 2)) for n in (1000, 3000, 10000, 30000, 100000, 300000, 1000000)]
    elif a.experiment == "features":
        points = [(d, d, 10, lambda d=d: synthetic(20000, d)) for d in (2, 4, 8, 16, 32)]
    elif a.experiment == "depth":
        points = [(k, 2, k, lambda: synthetic(100000, 2)) for k in (1, 2, 4, 6, 8, 10, 12, 16, 20)]
    else:
        with gzip.open(a.covertype, "rt") as f:
            data = [r[:10] + r[-1:] for r in csv.reader(f)]
        random.Random(42).shuffle(data)
        points = [(n, 10, 10, lambda n=n: data[:n]) for n in (10000, 50000, 100000, len(data))]
    experiment(a.experiment, points, a.systems, a.out)


if __name__ == "__main__":
    main()
