# Decision trees in one recursive SQL query

Trains an entropy-based decision tree (numerical features, any number of classes) with a single
`WITH RECURSIVE` statement: one iteration per level, no working tables, no driver program.
The same text runs in DuckDB, PostgreSQL, Umbra and TardisDB, and in LingoDB with our extension. The original
LingoDB, CUDACodeGeneral (on the GPU) and older versions of TardisDB run the same algorithm after the rewrites in `dialects.py`. Follow-up to
[Back to the Roots, BTW 2025](https://doi.org/10.18420/BTW2025-37).

| Path | Content |
|---|---|
| `sql/train.sql`, `sql/inference.sql` | the two queries |
| `dialects.py` | what TardisDB, LingoDB and CUDACodeGeneral need instead of `sql/train.sql`, and why |
| `run_dt.py` | runs both on a CSV file and compares the engines' trees |
| `tests/test_reference.py` | node-by-node comparison with a brute-force implementation |
| `bench/` | benchmarks and their results (`bench/results/*.csv`) |
| `web/` | interactive demonstration in the browser with DuckDB-Wasm |
| `paper/` | drafts of a short paper (`paper.tex`) and of a demonstration paper (`demo.tex`); `latexmk -pdf paper.tex demo.tex` |
| `data/iris.csv` | [Iris](https://archive.ics.uci.edu/dataset/53/iris) from the UCI repository, with an ID column |

```
./run_dt.py                             # example data, all installed engines
./run_dt.py data.csv -e duckdb --tree   # first column ID, last column class
./tests/test_reference.py
./bench/bench.py rows                   # needs scikit-learn for the comparison
./bench/bench.py covertype --covertype covtype.data.gz
node bench/browser.mjs copied           # web interface, needs Playwright; the page must be running
./bench/copied_sql.py copied            # the SQL copied from the page in native DuckDB and PostgreSQL
```

The systems are found in the `PATH` or given by environment variables. The setup of the benchmarks:

```
export DUCKDB=~/bin/duckdb UMBRA=$PWD/bench/umbra-docker.sh          # DuckDB 2.0.0, umbradb/umbra:26.11
export TARDISDB=~/tardis/sql LINGODB=~/lingo/sql CODEGENERAL=~/codegeneral/sql   # Release builds of the SQL shells
export PGOPTIONS="-c work_mem=1GB"                                    # PostgreSQL 18.6
export CPUS=2-17 PARALLEL=16                                          # cores of the benchmark, threads of Umbra
```

With `LINGODB_EXTENDED=1`, `LINGODB` is a build with the added functions, and gets `sql/train.sql` unchanged
(`lingodb-extended` in the results; `lingodb` is commit f98b015f with the rewritten query).

Likewise, `TARDISDB_EXTENDED=1` gives TardisDB the unchanged query, which it runs since commit 5c99aba
(`tardisdb-extended`; `tardisdb` is the rewritten query, both measured with commit 12d5ea1). It is slower: TardisDB
writes every CTE of the recursive step to a temporary table and sorts for `ORDER BY ... OFFSET 0`.

Build TardisDB, LingoDB and CUDACodeGeneral with `-DCMAKE_BUILD_TYPE=Release`. CUDACodeGeneral sets no build
type itself and is not optimized without it (4.5 times slower for 10,000 rows).

Nodes are integers: root `1`, children `2p` (left) and `2p + 1` (right), so left-right-right-left is `10110b` = 22.

## Web interface

`web/` is an interactive demonstration: DuckDB-Wasm runs the two SQL files in the browser, without a database server
and without network access once the page is loaded. Address: <https://maxemanuel.github.io/SQLroots/>, updated from `main`
by `.github/workflows/pages.yml`.

```
cd web
npm install
npm run dev                         # http://localhost:5173
npm run build && npm run preview    # static files in web/dist for any web server (35 MB, mostly DuckDB)
npm test                            # DuckDB-Wasm against the brute-force implementation, needs python3
```

- The statement is shown in its parts. A click on a part shows its intermediate result for the selected node,
  computed with the original text of the CTEs.
- *Replay* shows the tree after each iteration of the recursion. The query itself runs once, without interruption.
- *Split search* plots the entropy of all thresholds, *Data space* the regions of the tree for two features.
- The identifiers are translated to the names used in the paper (`ENGLISH` in `web/src/queries.js`);
  `sql/` remains the only source of the queries.
- Rows with missing values are left out. DuckDB-Wasm uses one thread: 100 000 rows with 2 features and depth 10 take
  about 5 s (`bench/results/browser.csv`).

| Example (`#name` in the URL) | Shows | Source |
|---|---|---|
| `#iris` | three classes, one separated by the first split; also used for the tests | `data/iris.csv` |
| `#weather` | 14 rows, can be checked by hand; text column encoded in SQL | Quinlan, `weather.numeric` of Weka |
| `#penguins` | text columns and missing values | [palmerpenguins](https://allisonhorst.github.io/palmerpenguins/), CC0, without the year |
| `#wine` | 13 features, five used | [UCI](https://archive.ics.uci.edu/dataset/109/wine), CC BY 4.0 |
| `#breast-cancer` | 30 features | [UCI](https://archive.ics.uci.edu/dataset/17/breast+cancer+wisconsin+diagnostic), CC BY 4.0 |
| `#xor` | greedy search: 15 nodes where 7 would do | generated in SQL |
| `#circle` | axis-parallel splits | generated in SQL |
| `#diagonal` | overfitting to 5 % label noise | generated in SQL |

A tour of about five minutes:

1. *Iris*: press *Replay*. Each round through parts 3 to 10 of the statement adds one level to the tree.
2. Select node 3 (`petal_width < 1.75`). *Split search* shows why this split won; click parts 4 to 8 to follow the numbers.
3. *Data space*: click into the plane. The path in the tree and the statement under *Classify* follow.
4. *XOR*: the curves of the root are flat, so the greedy search starts in the wrong place.
5. *Noisy diagonal*: raise the maximum depth from 6 to 20 and watch the tree learn the noise.
6. Open a CSV file from the audience.

## Limitations

- IDs must be unique and features must not be NULL; no categorical features, no pruning.
- Umbra: the build of December 2021 returns wrong trees with more than one thread, version 26.11 does not.
  `run_dt.py` uses one thread unless `PARALLEL` is set.
- `sql/inference.sql` runs in DuckDB, PostgreSQL and Umbra only; for the others, `run_dt.py` walks the tree itself.
- CUDACodeGeneral: 32-bit paths, i.e. at most depth 30.
- LingoDB removes duplicates even in a recursive `UNION ALL`. The query is not affected: `(pfad, id)` is unique.
- Specialized libraries are faster: see `bench/results`.
