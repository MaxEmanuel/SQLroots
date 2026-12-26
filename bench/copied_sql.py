#!/usr/bin/env python3
"""Run the SQL copied from the web interface in native DuckDB and PostgreSQL and compare the trees.

  node bench/browser.mjs copied && python3 bench/copied_sql.py copied

Needs the duckdb package (same version as DuckDB-Wasm for comparable times) and psql. Writes
results/browser_native.csv: whether both systems return the same tree, in how many nodes their splits
differ without the explicit rounding of the entropy, and training times of DuckDB in ms.
"""
import csv, io, os, re, statistics, subprocess, sys, tempfile, time
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parent.parent
RUNS = 7


def postgres(con, train):
    """Tree computed by PostgreSQL for table Data of the DuckDB connection."""
    types = {"ID": "ID BIGINT", "Class": "Class TEXT"}
    columns = ", ".join(types.get(name, f'"{name}" DOUBLE PRECISION') for name, *_ in con.execute("DESCRIBE Data").fetchall())
    con.execute("COPY Data TO 'exported' (FORMAT csv, HEADER)")     # in the temporary directory
    script = (f"CREATE TEMP TABLE Data ({columns});\n\\copy Data FROM STDIN WITH (FORMAT csv, HEADER true)\n"
              f"{Path('exported').read_text()}\\.\nANALYZE Data;\n{train}\n")
    p = subprocess.run(["psql", "-X", "-q", "--csv", "-v", "ON_ERROR_STOP=1", "-d", os.environ.get("PGDATABASE", "postgres")],
                       input=script, capture_output=True, text=True, check=True)
    tree = [(int(path), attr or None, float(thr) if thr else None, int(n), klass)
            for path, attr, thr, n, klass in list(csv.reader(io.StringIO(p.stdout)))[1:]]
    assert tree, "PostgreSQL returned no tree"
    return tree


def milliseconds(con, train, threads):
    con.execute(f"SET threads = {threads}")
    times = []
    for _ in range(RUNS if threads == 1 and con.execute("SELECT COUNT(*) FROM Data").fetchone()[0] < 5000 else 3):
        start = time.perf_counter()
        con.execute(train).fetchall()
        times.append(time.perf_counter() - start)
    return round(1000 * statistics.median(times))


def main():
    directory = Path(sys.argv[1]).resolve()
    out = [["data", "nodes", "same_tree_in_postgres", "different_splits_without_rounding", "duckdb_1_thread_ms", "duckdb_4_threads_ms"]]
    with tempfile.TemporaryDirectory() as work:     # the copied statements read the files from the current directory
        for f in [ROOT / "data/iris.csv", *(ROOT / "web/examples").glob("*.csv"), *directory.glob("*.csv")]:
            os.symlink(f, Path(work) / f.name)
        os.chdir(work)
        for file in sorted(directory.glob("*-train.sql")):
            name, train = file.name.removesuffix("-train.sql"), file.read_text()
            con = duckdb.connect()
            con.execute((directory / f"{name}-load.sql").read_text())
            con.execute("SET threads = 1")
            tree, same, differ = con.execute(train).fetchall(), "", ""
            if not name.startswith("synthetic"):
                same = postgres(con, train) == tree
                raw, n = re.subn(r"FLOOR\((\(nl \* LN\(nl\).*?\(n \* LN\(2\)\)) \* 1e9 \+ 0\.5\)", r"(\1)", train, flags=re.S)
                assert n == 1
                a, b = ({row[0]: row[1:3] for row in rows} for rows in (con.execute(raw).fetchall(), postgres(con, raw)))
                differ = sum(a.get(path) != b.get(path) for path in a.keys() | b.keys())
            out.append([name, len(tree), same, differ, milliseconds(con, train, 1), milliseconds(con, train, 4)])
            print(*out[-1], sep=",")
    with open(ROOT / "bench/results/browser_native.csv", "w", newline="") as f:
        csv.writer(f, lineterminator="\n").writerows(out)


if __name__ == "__main__":
    main()
