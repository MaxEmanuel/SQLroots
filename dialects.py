"""Rewrites of sql/train.sql for systems that cannot run its text unchanged.

DuckDB, PostgreSQL and Umbra run train.sql as it is. CUDACodeGeneral, LingoDB without our extension
and TardisDB before commit 5c99aba lack some of its functions, so that the lists below replace them by
equivalent expressions. The algorithm stays the same: one recursive query, one iteration per level, the same
splits (tests/test_reference.py).
Each replacement must match, so that a change of train.sql cannot silently break a variant.
"""
import os, re


def rewrite(sql, pairs):
    for old, new in pairs:
        if old not in sql:
            raise SystemExit(f"dialects.py: not found in the query: {old!r}")
        sql = sql.replace(old, new)
    return sql


def plain(sql):
    """Without comments and quoted identifiers."""
    sql = re.sub(r'"(\w+)"', r"\1", re.sub(r"--.*", "", sql))
    return "\n".join(line for line in sql.splitlines() if line.strip()) + "\n"


def closing(sql, i):
    """Index after the parenthesis that closes the one before i."""
    depth = 1
    while depth:
        depth += {"(": 1, ")": -1}.get(sql[i], 0)
        i += 1
    return i


def nest(sql, keep):
    """The CTEs of the recursive step as subqueries of the one that reads them, except those in keep."""
    start = sql.index("(WITH ") + 1
    end = closing(sql, start) - 1
    i, ctes = start + 5, []
    while m := re.compile(r"\s*,?\s*(\w+) AS \(").match(sql, i):
        i = closing(sql, m.end())
        ctes.append((m[1], sql[m.end():i - 1].strip()))
    rest = sql[i:end].strip()

    def inline(text, before):
        for name, body in reversed(before):
            if name not in keep:
                alias = rf"\b(FROM|JOIN) {name}\b(?: (?!JOIN\b|WHERE\b|ON\b)(\w+))?"
                text = re.sub(alias, lambda m: f"{m[1]} ({body}) {m[2] or name}", text)
        return text
    done = []
    for name, body in ctes:
        done.append((name, inline(body, done)))
    kept = ",\n    ".join(f"{name} AS (\n        {body}\n    )" for name, body in done if name in keep)
    return f"{sql[:start]}WITH {kept}\n    {inline(rest, done)}{sql[end:]}"


# no MODE(): the first class by descending count
MODE = ("""knoten AS (
    SELECT pfad, COUNT(*) AS anzahl, MODE() WITHIN GROUP (ORDER BY klasse) AS klasse
    FROM rek GROUP BY pfad
)""", """klassen AS (
    SELECT pfad, klasse, COUNT(*) AS m FROM rek GROUP BY pfad, klasse
),
gereiht AS (
    SELECT pfad, klasse, SUM(m) OVER (PARTITION BY pfad) AS anzahl,
           ROW_NUMBER() OVER (PARTITION BY pfad ORDER BY m DESC, klasse) AS rang
    FROM klassen
),
knoten AS (SELECT pfad, anzahl, klasse FROM gereiht WHERE rang = 1)""")

# no >> and no GROUP BY of an expression
SHIFT = ("""SELECT pfad >> 1 AS pfad, MIN(attribut) AS attribut, MIN(grenzwert) AS grenzwert
    FROM rek WHERE pfad > 1 GROUP BY pfad >> 1""",
         """SELECT eltern AS pfad, MIN(attribut) AS attribut, MIN(grenzwert) AS grenzwert
    FROM (SELECT pfad / 2 AS eltern, attribut, grenzwert FROM rek WHERE pfad > 1) kinder
    GROUP BY eltern""")

# no GREATEST: CASE
GREATEST = [("GREATEST(k - 1, 1)", "CASE WHEN k > 1 THEN k - 1 ELSE 1 END"),
            ("GREATEST(nc - k, 1)", "CASE WHEN nc > k THEN nc - k ELSE 1 END"),
            ("GREATEST(n - nl, 1)", "CASE WHEN n > nl THEN n - nl ELSE 1 END")]

CHILD = "CASE WHEN d.wert < z.grenzwert THEN 0 ELSE 1 END"


def tardisdb(sql):
    """No CASE, GREATEST, FLOOR, >>, MODE and quoted identifiers; CAST to BIGINT rounds. Every CTE of the
    step is a query of its own that writes a temporary table: nesting them halves the time.
    With TARDISDB_EXTENDED=1, TARDISDB is a build since commit 5c99aba, which has these functions, and gets
    the text unchanged."""
    if os.environ.get("TARDISDB_EXTENDED"):
        return sql
    return nest(plain(rewrite(sql, [
        MODE, SHIFT, ("ORDER BY a.id OFFSET 0", ""),
        ("GREATEST(k - 1, 1)", "ABS(k - 1.5) + 0.5"),            # max(m, 1) = |m - 1/2| + 1/2 for integers m >= 0
        ("GREATEST(nc - k, 1)", "ABS(nc - k - 0.5) + 0.5"),
        ("GREATEST(n - nl, 1)", "ABS(n - nl - 0.5) + 0.5"),
        ("""CASE WHEN (wert + naechster) / 2 > wert
                    THEN (wert + naechster) / 2 ELSE naechster END""", "(wert + naechster) / 2"),
        ("FLOOR((nl", "CAST((nl"), ("* 1e9 + 0.5)", "* 1e9 AS BIGINT)"),
        # sign of the difference; if two neighbouring doubles have no midpoint, this divides by zero (an error)
        (CHILD, "CAST((1 + (d.wert - z.grenzwert) / ABS(d.wert - z.grenzwert)) / 2 AS BIGINT)")])), keep=("aktiv", "bester"))


def lingodb(sql):
    """No LN (LOG of FLOAT8 only), GREATEST, FLOOR, >>, MODE, LEAD and COUNT(*) OVER. Windows always have
    ROWS frames: ties need a unique order. Only the last of equal values is a candidate, so that
    ROWS gives it the same sums as RANGE. Columns of the recursion have to be computed.
    With LINGODB_EXTENDED=1, LINGODB is a build that has these functions, and gets the text unchanged."""
    if os.environ.get("LINGODB_EXTENDED"):
        return sql
    w = "OVER (PARTITION BY pfad, attribut ORDER BY wert)"
    order = "PARTITION BY pfad, attribut ORDER BY wert, id"
    rows = f"OVER ({order} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)"
    sql = rewrite(sql, [
        MODE, (SHIFT[0], SHIFT[1].replace("MIN(attribut) AS attribut, MIN(grenzwert) AS grenzwert", "attribut, grenzwert")
               .replace("GROUP BY eltern", "GROUP BY eltern, attribut, grenzwert")),   # MIN of text is wrong
        ("CAST(1 AS BIGINT), ID, Klasse, CAST(NULL AS TEXT), CAST(NULL AS DOUBLE PRECISION)",
         "CAST(1 AS BIGINT), ID + 0, Klasse || '', '', CAST(0 AS FLOAT8)"),
        ("SELECT a.pfad, d.attribut, d.wert,", "SELECT a.pfad, d.attribut, d.wert, d.id,"),
        ("SELECT pfad, attribut, wert, n,\n               k *", "SELECT pfad, attribut, wert, id, n,\n               k *"),
        ("COUNT(*)     OVER (PARTITION BY a.pfad, d.attribut, a.klasse) ", "SUM(1) OVER (PARTITION BY a.pfad, d.attribut, a.klasse) "),
        ("COUNT(*)     OVER (PARTITION BY a.pfad, d.attribut) ", "SUM(1) OVER (PARTITION BY a.pfad, d.attribut) "),
        (f"LEAD(wert) {w}", f"MIN(wert) OVER ({order} ROWS BETWEEN 1 FOLLOWING AND 1 FOLLOWING)"),
        (f"COUNT(*)   {w}", f"ROW_NUMBER() OVER ({order})"),
        (f"SUM(dl)    {w}", f"SUM(dl) {rows}"), (f"SUM(dr)    {w}", f"SUM(dr) {rows}"),
        *GREATEST,
        ("FLOOR((nl", "CAST((nl"), ("* 1e9 + 0.5)", "* CAST(1000000000 AS FLOAT8) + CAST(0.5 AS FLOAT8) AS BIGINT)"),
        ("ORDER BY a.id OFFSET 0", ""),
        ("z.id, z.klasse, z.attribut, z.grenzwert", "z.id + 0, z.klasse || '', z.attribut || '', z.grenzwert + 0")])
    sql = re.sub(r"\bLN\((CASE .*? END|[^()]*)\)", r"LOG(CAST(\1 AS FLOAT8))", sql)
    sql = plain(sql)
    # daten_lang moves into the step, the only place that reads it: CTEs from outside fail there
    pivot = re.search(r"daten_lang\(id, attribut, wert\) AS \(\n.*?\n\),\n", sql, re.S)[0]
    return rewrite(sql.replace(pivot, ""), [("(WITH aktiv AS (", "(WITH " + pivot + "aktiv AS (")])


def codes(features):
    """CUDACodeGeneral: attributes as integers, in the order of their names (as ties are broken)."""
    return {f: i + 1 for i, f in enumerate(sorted(features))}


def codegeneral(sql, features):
    """No GREATEST, >> and MODE. Join keys must be integers: integer attributes (codes()), and 32-bit paths
    (depth <= 30), to which a comparison can be added, but not a CASE. The LEFT JOIN of the results fails."""
    for f, code in codes(features).items():
        sql = rewrite(sql, [(f"'{f}'", str(code))])
    i = sql.index("SELECT k.pfad, s.attribut")
    sql = sql[:i].rstrip() + """,
alle AS (
    SELECT pfad, 0 AS attribut, 0.0 AS grenzwert, anzahl, klasse FROM knoten
    UNION ALL SELECT pfad, attribut, grenzwert, 0, '' FROM splits
)
SELECT pfad, MAX(attribut) AS attribut, MAX(grenzwert) AS grenzwert, MAX(anzahl) AS anzahl, MAX(klasse) AS klasse
FROM alle GROUP BY pfad ORDER BY pfad;
"""
    return plain(rewrite(sql, [
        MODE, SHIFT, *GREATEST,
        ("CAST(1 AS BIGINT), ID, Klasse, CAST(NULL AS TEXT), CAST(NULL AS DOUBLE PRECISION)",
         "1, ID, Klasse, 0, CAST(0 AS DOUBLE)"),
        (CHILD, "(d.wert >= z.grenzwert)")]))
