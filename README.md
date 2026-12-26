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
| `paper/` | draft of a short paper; `latexmk -pdf paper.tex` |
| `data/iris.csv` | [Iris](https://archive.ics.uci.edu/dataset/53/iris) from the UCI repository, with an ID column |

```
./run_dt.py                             # example data, all installed engines
./run_dt.py data.csv -e duckdb --tree   # first column ID, last column class
./tests/test_reference.py
./bench/bench.py rows                   # needs scikit-learn for the comparison
./bench/bench.py covertype --covertype covtype.data.gz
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

## Limitations

- IDs must be unique and features must not be NULL; no categorical features, no pruning.
- Umbra: the build of December 2021 returns wrong trees with more than one thread, version 26.11 does not.
  `run_dt.py` uses one thread unless `PARALLEL` is set.
- `sql/inference.sql` runs in DuckDB, PostgreSQL and Umbra only; for the others, `run_dt.py` walks the tree itself.
- CUDACodeGeneral: 32-bit paths, i.e. at most depth 30.
- LingoDB removes duplicates even in a recursive `UNION ALL`. The query is not affected: `(pfad, id)` is unique.
- Specialized libraries are faster: see `bench/results`.
