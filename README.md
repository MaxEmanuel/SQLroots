# Decision trees in one recursive SQL query

Trains an entropy-based decision tree (numerical features, any number of classes) with a single
`WITH RECURSIVE` statement: one iteration per level, no working tables, no driver program.
The same text runs in DuckDB, PostgreSQL and Umbra. Follow-up to
[Back to the Roots, BTW 2025](https://doi.org/10.18420/BTW2025-37).

| Path | Content |
|---|---|
| `sql/train.sql`, `sql/inference.sql` | the two queries |
| `run_dt.py` | runs both on a CSV file and compares the engines' trees |
| `tests/test_reference.py` | node-by-node comparison with a brute-force implementation |
| `bench/` | benchmarks and their results (`bench/results/*.csv`) |
| `web/` | web interface: training in the browser with DuckDB-Wasm |
| `paper/` | draft of a short paper; `latexmk -pdf paper.tex` |
| `data/iris.csv` | [Iris](https://archive.ics.uci.edu/dataset/53/iris) from the UCI repository, with an ID column |

```
./run_dt.py                             # example data, all installed engines
./run_dt.py data.csv -e duckdb --tree   # first column ID, last column class
./tests/test_reference.py
./bench/bench.py rows                   # needs scikit-learn for the comparison
./bench/bench.py covertype --covertype covtype.data.gz
```

Nodes are integers: root `1`, children `2p` (left) and `2p + 1` (right), so left-right-right-left is `10110b` = 22.

## Web interface

`web/` runs the same two SQL files in the browser with DuckDB-Wasm, without a database server, and draws the tree:
class distribution per node, the way of a single tuple to its leaf, the rows of a node and the executed SQL.
CSV files are read locally; class and features can be chosen, IDs are the row numbers.

```
cd web
npm install
npm run dev       # http://localhost:5173
npm run build     # static files in web/dist for any web server (35 MB, mostly DuckDB)
npm test          # DuckDB-Wasm against the brute-force implementation, needs python3
```

Rows with missing values are left out. DuckDB-Wasm uses one thread: 100 000 rows with 2 features and depth 10 take
about 5 s (measured in Node.js).

## Limitations

- IDs must be unique and features must not be NULL; no categorical features, no pruning.
- Umbra: the build tested (2016-2021) returns wrong trees with more than one thread.
  `run_dt.py` therefore sets `PARALLEL=1`.
- Specialized libraries are faster: see `bench/results`.
