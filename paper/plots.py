#!/usr/bin/env python3
"""Generate the figure and the table from bench/results."""
import csv
from pathlib import Path
H = Path(__file__).resolve().parent
R = H.parent / "bench/results"
def load(n):
    return list(csv.DictReader(open(R / f"{n}.csv")))
# two curves per system at most: solid with all threads, dashed with one
STYLE = [("single-duckdb", "DuckDB", "blue,mark=*"), ("single-duckdb-1thread", "DuckDB (1 thread)", "blue,dashed,mark=o,mark options=solid"),
         ("single-umbra", "Umbra", "orange!90!black,mark=triangle*"), ("single-umbra-1thread", "Umbra (1 thread)", "orange!90!black,dashed,mark=triangle,mark options=solid"),
         ("single-postgres", "PostgreSQL", "red,mark=square*"),
         ("lingodb-extended", "LingoDB (extended)", "violet,mark=diamond*"), ("tardisdb", "TardisDB (rewrite)", "green!50!black,mark=pentagon*"),
         ("codegeneral", "CUDACodeGeneral (GPU)", "magenta!70!black,mark=star"),
         ("levelwise-duckdb", "DuckDB, level-wise", "teal,mark=x"),
         ("sklearn", "scikit-learn", "black,mark=+")]
def plot(name, xlabel, extra):
    rows = load(name)
    s = f"\\begin{{tikzpicture}}\\begin{{axis}}[width=0.345\\textwidth,height=4.6cm,ymode=log,xlabel={{{xlabel}}},grid=major,grid style={{gray!25}},mark size=1.6pt,tick label style={{font=\\scriptsize}},label style={{font=\\small}},{extra}]\n"
    for key, label, st in STYLE:
        pts = [(r[name], r["seconds"]) for r in rows if r["system"] == key and r["seconds"][0].isdigit()]
        s += f"\\addplot[{st},semithick] coordinates {{" + " ".join(f"({x},{y})" for x, y in pts) + "};\n" if pts else f"\\addlegendimage{{{st},semithick}}\n"
        if "legend to name" in extra:
            s += f"\\addlegendentry{{{label}}}\n"
    return s + "\\end{axis}\\end{tikzpicture}"
LEG = "legend columns=5,legend style={font=\\small,draw=none},legend to name=leg"
(H / "figure.tex").write_text(plot("rows", "Rows (2 features, depth 10)", "ylabel={Training time [s]},xmode=log," + LEG) + "\\hfill\n"
    + plot("features", "Features (20\\,000 rows, depth 10)", "xmode=log,log basis x=2") + "\\hfill\n"
    + plot("depth", "Maximum depth (100\\,000 rows, 2 features)", "") + "\n\n\\ref{leg}\n")
rows = {(r["system"], int(r["covertype"])): r for r in load("covertype")}
COLUMNS = [("single-duckdb", "DuckDB"), ("levelwise-duckdb", "DuckDB, level-wise"), ("single-umbra", "Umbra"), ("lingodb-extended", "LingoDB (extended)"),
           ("tardisdb", "TardisDB (rewrite)"), ("codegeneral", "CUDACodeGeneral (GPU)"), ("single-postgres", "PostgreSQL"), ("sklearn", "scikit-learn")]
sizes = sorted({x[1] for x in rows})
def sec(s, n):
    v = rows[s, n]["seconds"] if (s, n) in rows else "--"
    return f"{float(v):.2f}" if v[0].isdigit() else "--"
def line(label, cells):
    return label + " & " + " & ".join(cells) + "\\\\\n"
t = f"\\begin{{tabular}}{{@{{}}l{'r' * len(sizes)}@{{}}}}\\toprule\n"
t += line("Rows", [f"{n:,}".replace(",", "\\,") for n in sizes]) + "\\midrule\n"
t += "".join(line(label, [sec(s, n) for n in sizes]) for s, label in COLUMNS) + "\\midrule\n"
for s, label in (("single-duckdb", "Accuracy, SQL"), ("sklearn", "Accuracy, scikit-learn")):
    t += line(label, [f"{100 * float(rows[s, n]['accuracy']):.1f}\\,\\%" for n in sizes])
(H / "table.tex").write_text(t + "\\bottomrule\\end{tabular}\n")
