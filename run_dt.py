#!/usr/bin/env python3
"""Train and evaluate the single-query decision tree in several database systems.

  ./run_dt.py                                 data/iris.csv, all engines found
  ./run_dt.py data.csv -e umbra duckdb        chosen engines
  ./run_dt.py data.csv --depth 5 --tree       limit the depth, print the tree

CSV with header: first column = unique ID, last column = class, rest = numerical features.
PostgreSQL uses temporary tables only (database: --pgdatabase or $PGDATABASE).
The others run in memory. TardisDB, LingoDB and CUDACodeGeneral run a rewritten query (dialects.py)
and train only; their predictions are read off the tree here.

The commands are those below, or the environment variables DUCKDB, POSTGRES, UMBRA, TARDISDB, LINGODB
and CODEGENERAL (the SQL shell of each system, e.g. TARDISDB=~/TardisDB/build/sql).
"""
import argparse, csv, os, re, shlex, shutil, signal, subprocess, sys, tempfile, time
from pathlib import Path

import dialects

HERE = Path(__file__).resolve().parent
DEFAULT = HERE / "data/iris.csv"
TIMEOUT = 600
SCALE = 100000000
PAGES = 31
BINARY = {"duckdb": "duckdb", "postgres": "psql", "umbra": "umbrasql",
          "tardisdb": "tardisdb-sql", "lingodb": "lingodb-sql", "codegeneral": "codegeneral-sql"}
COMMAND = {e: shlex.split(os.path.expanduser(os.environ.get(e.upper(), b))) for e, b in BINARY.items()}
TRAIN_ONLY = ("tardisdb", "lingodb", "codegeneral")


def installed():
    return [e for e in BINARY if shutil.which(COMMAND[e][0])]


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


def train_only(engine, path, features, depth):
    """Statements for the systems with a query of their own: load, train and return the tree."""
    train = queries(features, depth)[0]
    train = dialects.codegeneral(train, features) if engine == "codegeneral" else getattr(dialects, engine)(train)
    double, text = ("DOUBLE", "VARCHAR(20)") if engine == "codegeneral" else ("FLOAT8", "TEXT")
    copy = {"tardisdb": "WITH (FORMAT csv, HEADER true)", "lingodb": "DELIMITER ',' CSV HEADER",
            "codegeneral": "DELIMITER ',' HEADER"}[engine]
    columns = ", ".join(f"{f} {double}" for f in features)
    result = ""
    if engine == "codegeneral":                          # its shell prints four decimals
        train = train.replace("SELECT pfad, attribut, grenzwert, 0, '' FROM splits",
                              f"SELECT pfad, attribut, grenzwert * {SCALE}, 0, '' FROM splits")
    else:
        train = ("CREATE TABLE baum (pfad BIGINT, attribut TEXT, grenzwert FLOAT8, anzahl BIGINT, klasse TEXT);\n"
                 "INSERT INTO baum\n" + train.replace("ORDER BY k.pfad", ""))
        result = "SELECT pfad, attribut, grenzwert, anzahl, klasse FROM baum ORDER BY pfad;\n"
    if engine == "lingodb":                              # its shell prints at most 200 rows
        result = "SELECT COUNT(*) FROM baum;\n" + "".join(
            f"SELECT pfad, attribut, grenzwert, anzahl, klasse FROM baum WHERE pfad - (pfad / {PAGES}) * {PAGES} = {i};\n"
            for i in range(PAGES))
    return (f"CREATE TABLE Daten (ID INTEGER, {columns}, Klasse {text});\nCOPY Daten FROM '{path}' {copy};\n"
            f"{train}{result}")


def run_train_only(engine, path, features, depth, env=None, timeout=None):
    """The tree and the seconds the system reports for the training query, with compilation."""
    with tempfile.TemporaryDirectory() as tmp:
        file = path
        if engine == "codegeneral":                      # compares the header with lower-case names
            file = Path(tmp) / "data.csv"
            with open(path) as src, open(file, "w") as dst:
                dst.write(src.readline().lower())
                shutil.copyfileobj(src, dst)
        db = [tempfile.mkdtemp(dir=tmp)] if engine == "lingodb" else []
        out = shell(COMMAND[engine] + db, "\\timing\n" + train_only(engine, file, features, depth), env, timeout)
    # the third (codegeneral) or fourth statement trains
    time_ms, compile_ms = re.findall(r"Time: ([\d.]+) ms(?: \(compilation ([\d.]+))?", out)[2 if engine == "codegeneral" else 3]
    run_train_only.compile = float(compile_ms or 0) / 1000
    seconds = float(time_ms) / 1000
    rows = [[c.strip() for c in l.strip().strip("|").split("\t" if engine == "tardisdb" else "|")]
            for l in out.splitlines()]
    if engine == "lingodb":
        count = next(int(r[0]) for r in rows if len(r) == 1 and r[0].isdigit())
    rows = [r for r in rows if len(r) == 5 and r[0].isdigit()]
    if engine == "lingodb" and count != len(rows):
        raise RuntimeError(f"read {len(rows)} of {count} nodes: increase PAGES")
    names = {str(c): f for f, c in dialects.codes(features).items()} if engine == "codegeneral" else {}
    leaf, scale = ("NULL", "null", "0"), SCALE if engine == "codegeneral" else 1
    tree = [(int(r[0]), None if r[1] in leaf else names.get(r[1], r[1]), None if r[1] in leaf else float(r[2]) / scale,
             int(r[3]), r[4]) for r in rows]
    return sorted(tree), seconds


def shell(cmd, sql, env=None, timeout=None, both=False):
    """Output of an SQL shell; exceptions for errors, also for those that do not end the shell."""
    env = {k: v for k, v in {**os.environ, **(env or {})}.items() if k != "AI_AGENT"}   # changes DuckDB's output
    p = subprocess.run(cmd, input=sql, capture_output=True, text=True, env=env, timeout=timeout or TIMEOUT)
    out = p.stdout + "\n" + p.stderr
    errors = [l for l in out.splitlines() if re.match(r"(\S+ )*(ERROR|FEHLER|\w+ Error|Error|error|LOWERING|OPTIMIZER):", l)]
    if p.returncode or errors:
        raise RuntimeError("\n".join(errors) or p.stderr.strip()[-300:] or f"exit code {p.returncode}")
    return p.stdout + "\n" + p.stderr if both else p.stdout


def predict(tree, features, path):
    """The class of each row, by walking the tree."""
    nodes, column = {n[0]: n for n in tree}, {f: i + 1 for i, f in enumerate(features)}
    result = {}
    with open(path, newline="") as f:
        for r in list(csv.reader(f))[1:]:
            p = 1
            while r and nodes[p][1]:
                p = 2 * p + (float(r[column[nodes[p][1]]]) >= nodes[p][2])
            if r:
                result[int(r[0])] = nodes[p][4]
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
    """Tree, predictions and seconds of training and inference with sql/*.sql, start of the process included."""
    cmd = COMMAND[engine] + {"duckdb": ["-csv", "-bail", ":memory:"],
                             "postgres": ["-X", "-q", "--csv", "-v", "ON_ERROR_STOP=1", "-d", args.pgdatabase],
                             "umbra": ["", "/dev/stdin"]}[engine]
    start = time.perf_counter()
    out = shell(cmd, sql, {"PARALLEL": str(args.umbra_threads)} if engine == "umbra" else None)
    seconds = time.perf_counter() - start
    lines = [l for l in out.splitlines() if l and not l.startswith("INFO:")]
    rows = [shlex.split(l) for l in lines] if engine == "umbra" else list(csv.reader(lines))
    rows = [r for r in rows if r and r[0].isdigit()]        # drops the headers
    null = ("", "NULL")
    tree = [(int(r[0]), None if r[1] in null else r[1], None if r[2] in null else float(r[2]),
             int(r[3]), r[4]) for r in rows if len(r) == 5]
    predictions = {int(r[0]): r[2] for r in rows if len(r) == 3}
    return tree, predictions, seconds


def evaluate(engine, path, features, depth, args):
    """As run(), for every engine; if train.sql needs a rewrite, seconds are those of training only."""
    if engine in TRAIN_ONLY:
        tree, seconds = run_train_only(engine, path, features, depth)
        return tree, predict(tree, features, path), seconds
    return run(engine, script(engine, path, features, depth), args)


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
    ap.add_argument("--umbra-threads", type=int, default=int(os.environ.get("PARALLEL", 1)),
                    help="default $PARALLEL or 1; more than 1 gives wrong trees in the build of 2021, 26.11 is right")
    args = ap.parse_args()
    if not 0 <= args.depth <= 62:
        ap.error("--depth must be between 0 and 62")

    path = args.csv.resolve()
    with open(path, newline="") as f:
        reader = csv.reader(f)
        header = next(reader)
        truth = {int(r[0]): r[-1] for r in reader if r}
    features = [re.sub(r"\W+", "_", h.strip(' "')) for h in header[1:-1]]
    engines = args.engines or installed()
    if args.sql:
        for e in engines:
            print(f"-- {e}\n{(train_only if e in TRAIN_ONLY else script)(e, path, features, args.depth)}")
        return 0

    print(f"{path.name}: {len(truth)} rows, features {', '.join(features)}, max. depth {args.depth}\n")
    print(f"{'engine':12}{'nodes':>7}{'depth':>7}{'train acc.':>12}{'total time':>12}")
    reference, failed = None, False
    for e in engines:
        try:
            tree, pred, seconds = evaluate(e, path, features, args.depth, args)
            if not tree or pred.keys() != truth.keys():
                raise RuntimeError(f"incomplete result: {len(tree)} nodes, {len(pred)} predictions")
        except (RuntimeError, OSError) as err:
            print(f"{e:12} failed: {err}")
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
        print(f"{e:12}{len(tree):7}{depth:7}{accuracy:12.1%}{seconds:11.2f}s{note}")
        if args.tree and (reference[0] == e or "DIFFERS" in note):
            show(tree)
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
