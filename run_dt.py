#!/usr/bin/env python3
"""Train and evaluate the single-query decision tree in DuckDB, PostgreSQL and Umbra.

  ./run_dt.py                                 data/iris.csv, all engines found
  ./run_dt.py data.csv -e umbra duckdb        chosen engines
  ./run_dt.py data.csv --depth 5 --tree       limit the depth, print the tree

CSV with header: first column = unique ID, last column = class, rest = numerical features.
PostgreSQL uses temporary tables only (database: --pgdatabase or $PGDATABASE).
DuckDB and Umbra run in memory.
"""
import argparse, csv, os, re, shlex, shutil, signal, subprocess, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT = HERE / "data/iris.csv"
BINARY = {"duckdb": "duckdb", "postgres": "psql", "umbra": "umbrasql"}


def queries(features, depth):
    """Read both queries; insert the feature list and the maximum depth."""
    pivot = " UNION ALL\n".join(f"    SELECT ID, '{f}', \"{f}\" FROM Daten" for f in features)
    result = []
    for name in ("train.sql", "inference.sql"):
        sql = (HERE / "sql" / name).read_text()
        sql, n = re.subn(r"(daten_lang\(id, attribut, wert\) AS \(\n).*?(\n\),)",
                         lambda m: m[1] + pivot + m[2], sql, count=1, flags=re.S)
        if n != 1:
            sys.exit(f"{name}: daten_lang not found")
        result.append(sql)
    if "pfad < 1048576 " not in result[0]:
        sys.exit("train.sql: depth limit not found")
    result[0] = result[0].replace("pfad < 1048576 ", f"pfad < {2 ** depth} ")
    return result


def script(engine, path, features, depth):
    train, infer = queries(features, depth)
    temp = "TEMP " if engine == "postgres" else ""
    file = str(path).replace("'", "''")
    load = {"duckdb": f"COPY Daten FROM '{file}' (FORMAT csv, HEADER true);",
            "postgres": f"\\copy Daten FROM '{file}' WITH (FORMAT csv, HEADER true)",
            "umbra": f"COPY Daten FROM '{file}' WITH (FORMAT csv, HEADER true);"}[engine]
    columns = ", ".join(f'"{f}" DOUBLE PRECISION' for f in features)
    # temporary tables are never auto-analyzed; also end the server process if we are killed
    pg = engine == "postgres"
    setup = "SET client_connection_check_interval = '1s';\n" if pg else ""
    stats = (lambda t: f"ANALYZE {t};\n") if pg else (lambda t: "")
    return f"""{setup}CREATE {temp}TABLE Daten (ID INTEGER, {columns}, Klasse TEXT);
{load}
{stats("Daten")}CREATE {temp}TABLE baum (pfad BIGINT, attribut TEXT, grenzwert DOUBLE PRECISION, anzahl BIGINT, klasse TEXT);
INSERT INTO baum
{train}
{stats("baum")}SELECT pfad, attribut, grenzwert, anzahl, klasse FROM baum ORDER BY pfad;
{infer}
"""


def run(engine, sql, args):
    env = dict(os.environ)
    cmd = {"duckdb": ["duckdb", "-csv", "-bail", ":memory:"],
           "postgres": ["psql", "-X", "-q", "--csv", "-v", "ON_ERROR_STOP=1", "-d", args.pgdatabase],
           "umbra": ["umbrasql", "", "/dev/stdin"]}[engine]
    if engine == "duckdb":
        env.pop("AI_AGENT", None)
    if engine == "umbra":
        # This Umbra build computes wrong window results inside the recursion with >1 thread.
        env["PARALLEL"] = str(args.umbra_threads)
    start = time.perf_counter()
    p = subprocess.run(cmd, input=sql, capture_output=True, text=True, env=env)
    seconds = time.perf_counter() - start
    errors = [l for l in (p.stderr + "\n" + p.stdout).splitlines()
              if re.match(r"(\S+ )*(ERROR|FEHLER|\w+ Error):", l)]
    if p.returncode or errors:
        raise RuntimeError("\n".join(errors) or p.stderr.strip() or f"exit code {p.returncode}")
    lines = [l for l in p.stdout.splitlines() if l and not l.startswith("INFO:")]
    rows = [shlex.split(l) for l in lines] if engine == "umbra" else list(csv.reader(lines))
    rows = [r for r in rows if r and r[0].isdigit()]        # drops the headers
    null = ("", "NULL")
    tree = [(int(r[0]), None if r[1] in null else r[1], None if r[2] in null else float(r[2]),
             int(r[3]), r[4]) for r in rows if len(r) == 5]
    predictions = {int(r[0]): r[2] for r in rows if len(r) == 3}
    return tree, predictions, seconds


def show(tree):
    nodes = {n[0]: n for n in tree}

    def walk(p, indent, label):
        _, attribute, threshold, count, klass = nodes[p]
        text = f"{attribute} < {threshold:g}?" if attribute else f"-> {klass}"
        print(f"  {indent}{label}{text}  [{p:b}, n={count}]")
        if attribute:
            walk(2 * p, indent + "   ", "L: ")
            walk(2 * p + 1, indent + "   ", "R: ")
    walk(1, "", "")


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))      # lets subprocess kill its child
    sys.stdout.reconfigure(line_buffering=True)
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("csv", nargs="?", type=Path, default=DEFAULT)
    ap.add_argument("-e", "--engines", nargs="+", choices=BINARY)
    ap.add_argument("--depth", type=int, default=20, help="maximum depth, 0 to 62 (default 20)")
    ap.add_argument("--tree", action="store_true", help="print the tree (once if all agree)")
    ap.add_argument("--sql", action="store_true", help="only print the generated SQL")
    ap.add_argument("--pgdatabase", default=os.environ.get("PGDATABASE", "postgres"))
    ap.add_argument("--umbra-threads", type=int, default=1, help="more than 1 gave wrong trees")
    args = ap.parse_args()
    if not 0 <= args.depth <= 62:
        ap.error("--depth must be between 0 and 62")

    path = args.csv.resolve()
    with open(path, newline="") as f:
        reader = csv.reader(f)
        header = next(reader)
        truth = {int(r[0]): r[-1] for r in reader if r}
    features = [re.sub(r"\W+", "_", h.strip(' "')) for h in header[1:-1]]
    engines = args.engines or [e for e in BINARY if shutil.which(BINARY[e])]
    if args.sql:
        for e in engines:
            print(f"-- {e}\n{script(e, path, features, args.depth)}")
        return 0

    print(f"{path.name}: {len(truth)} rows, features {', '.join(features)}, max. depth {args.depth}\n")
    print(f"{'engine':10}{'nodes':>7}{'depth':>7}{'train acc.':>12}{'total time':>12}")
    reference, failed = None, False
    for e in engines:
        try:
            tree, pred, seconds = run(e, script(e, path, features, args.depth), args)
            if not tree or pred.keys() != truth.keys():
                raise RuntimeError(f"incomplete result: {len(tree)} nodes, {len(pred)} predictions")
        except (RuntimeError, OSError) as err:
            print(f"{e:10} failed: {err}")
            failed = True
            continue
        accuracy = sum(pred[i] == truth[i] for i in truth) / len(truth)
        note = ""
        shape = [(p, a, None if t is None else round(t, 9), n) for p, a, t, n, _ in tree]
        if reference is None:
            reference = (e, shape)
        elif shape != reference[1]:
            note, failed = f"  TREE DIFFERS from {reference[0]}", True
        else:
            note = f"  same tree as {reference[0]}"
        depth = max(n[0].bit_length() for n in tree) - 1
        print(f"{e:10}{len(tree):7}{depth:7}{accuracy:12.1%}{seconds:11.2f}s{note}")
        if args.tree and (reference[0] == e or "DIFFERS" in note):
            show(tree)
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
