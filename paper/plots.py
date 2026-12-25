#!/usr/bin/env python3
"""Generate the figure and the table from bench/results."""
import csv
from pathlib import Path
H = Path(__file__).resolve().parent
R = H.parent / "bench/results"
def load(n):
    return list(csv.DictReader(open(R / f"{n}.csv")))
STYLE = [("single-duckdb", "DuckDB", "blue,mark=*"), ("single-duckdb-1thread", "DuckDB (1 thread)", "blue,dashed,mark=o,mark options=solid"),
         ("single-postgres", "PostgreSQL", "red,mark=square*"), ("single-umbra-1thread", "Umbra (1 thread)", "orange!90!black,mark=triangle*"),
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
LEG = "legend columns=4,legend style={font=\\small,draw=none},legend to name=leg"
(H / "figure.tex").write_text(plot("rows", "Rows (2 features, depth 10)", "ylabel={Training time [s]},xmode=log," + LEG) + "\\hfill\n"
    + plot("features", "Features (20\\,000 rows, depth 10)", "xmode=log,log basis x=2") + "\\hfill\n"
    + plot("depth", "Maximum depth (100\\,000 rows, 2 features)", "") + "\n\n\\ref{leg}\n")
rows = {(r["system"], int(r["covertype"])): r for r in load("covertype")}
t = "\\begin{tabular}{@{}rrrrrrr@{}}\\toprule\n& \\multicolumn{4}{c}{Training time [s]} & \\multicolumn{2}{c}{Accuracy}\\\\\\cmidrule(r){2-5}\\cmidrule{6-7}\nRows & DuckDB & level-wise & PostgreSQL & sklearn & SQL & sklearn\\\\\\midrule\n"
for n in sorted({k[1] for k in rows}):
    sec = lambda s: f"{float(rows[s, n]['seconds']):.2f}" if (s, n) in rows else "--"
    acc = lambda s: f"{100 * float(rows[s, n]['accuracy']):.1f}\\,\\%"
    t += f"{n:,}".replace(",", "\\,") + f" & {sec('single-duckdb')} & {sec('levelwise-duckdb')} & {sec('single-postgres')} & {sec('sklearn')} & {acc('single-duckdb')} & {acc('sklearn')}\\\\\n"
(H / "table.tex").write_text(t + "\\bottomrule\\end{tabular}\n")
