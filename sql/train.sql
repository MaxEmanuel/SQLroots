-- Decision tree training (entropy, numerical features, any number of classes)
-- in ONE query: one recursive iteration = one level of the tree.
-- Runs unchanged in DuckDB, PostgreSQL and Umbra (Umbra: set PARALLEL=1, see ../run_dt.py). Reads only
--   Daten(ID, <features>, Klasse)     -- ID unique, no NULLs
--
-- Path encoding (BIGINT): root = 1, left child = 2p, right child = 2p + 1.
--   The leading 1 marks the start, then one bit per level (L = 0, R = 1):
--   LRRL  ->  1 0110b = 22
--   parent = p >> 1, went right = p & 1, level d <=> 2^d <= p < 2^(d+1)
--
-- Adapt to other data: the feature list in daten_lang. In DuckDB this can be generic:
--   SELECT ID, attribut, wert FROM (UNPIVOT Daten ON COLUMNS(* EXCLUDE (ID, Klasse))
--                                   INTO NAME attribut VALUE wert)
WITH RECURSIVE
daten_lang(id, attribut, wert) AS (
    SELECT ID, 'sepal_length', sepal_length FROM Daten
    UNION ALL SELECT ID, 'sepal_width', sepal_width FROM Daten
    UNION ALL SELECT ID, 'petal_length', petal_length FROM Daten
    UNION ALL SELECT ID, 'petal_width', petal_width FROM Daten
),
-- One row per tuple and level: tuple id is in node pfad, and got there because
-- the PARENT was split on attribut < grenzwert.
rek(pfad, id, klasse, attribut, grenzwert) AS (
    SELECT CAST(1 AS BIGINT), ID, Klasse, CAST(NULL AS TEXT), CAST(NULL AS DOUBLE PRECISION)
    FROM Daten
  UNION ALL
    (WITH aktiv AS (
        SELECT pfad, id, klasse FROM rek
        WHERE pfad < 1048576                         -- max. depth 20 = 2^20 (at most 2^62)
    ),
    -- k: how many tuples of the same class are at or before this one, nc: in the node
    gezaehlt AS (
        SELECT a.pfad, d.attribut, d.wert,
               ROW_NUMBER() OVER (PARTITION BY a.pfad, d.attribut, a.klasse ORDER BY d.wert) AS k,
               COUNT(*)     OVER (PARTITION BY a.pfad, d.attribut, a.klasse)                 AS nc,
               COUNT(*)     OVER (PARTITION BY a.pfad, d.attribut)                           AS n
        FROM aktiv a JOIN daten_lang d ON d.id = a.id
    ),
    -- With f(x) = x ln x:  n * H(node) = f(n) - SUM over classes f(count of class).
    -- Moving a tuple from right to left changes only its own class, so both
    -- class sums are running sums of differences of f.
    delta AS (
        SELECT pfad, attribut, wert, n,
               k * LN(k) - (k - 1) * LN(GREATEST(k - 1, 1))                      AS dl,
               (nc - k + 1) * LN(nc - k + 1) - (nc - k) * LN(GREATEST(nc - k, 1)) AS dr
        FROM gezaehlt
        WHERE nc < n                                 -- pure nodes are leaves
    ),
    laufend AS (
        SELECT pfad, attribut, wert, n,
               LEAD(wert) OVER (PARTITION BY pfad, attribut ORDER BY wert) AS naechster,
               COUNT(*)   OVER (PARTITION BY pfad, attribut ORDER BY wert) AS nl,  -- incl. ties
               SUM(dl)    OVER (PARTITION BY pfad, attribut ORDER BY wert) AS sl,
               SUM(dr)    OVER (PARTITION BY pfad, attribut)
             - SUM(dr)    OVER (PARTITION BY pfad, attribut ORDER BY wert) AS sr
        FROM delta
    ),
    kandidaten AS (
        SELECT pfad, attribut,
               CASE WHEN (wert + naechster) / 2 > wert
                    THEN (wert + naechster) / 2 ELSE naechster END AS grenzwert,
               -- weighted entropy in units of 1e-9: rounded so that floating point noise
               -- cannot decide ties (CAST AS DECIMAL rounds or truncates, depending on the system)
               FLOOR((nl * LN(nl) - sl + (n - nl) * LN(GREATEST(n - nl, 1)) - sr)
                     / (n * LN(2)) * 1e9 + 0.5) AS entropie
        FROM laufend
        WHERE naechster > wert                       -- only between distinct values
    ),
    bester AS (
        SELECT pfad, attribut, grenzwert,
               ROW_NUMBER() OVER (PARTITION BY pfad
                                  ORDER BY entropie, attribut, grenzwert) AS rang
        FROM kandidaten
    ),
    -- First assign the tuples to the split of their node, then look up the one value
    -- needed. ORDER BY ... OFFSET 0 keeps optimizers from joining on attribut first.
    ziel AS (
        SELECT a.pfad, a.id, a.klasse, b.attribut, b.grenzwert
        FROM bester b JOIN aktiv a ON a.pfad = b.pfad
        WHERE b.rang = 1
        ORDER BY a.id OFFSET 0
    )
    SELECT 2 * z.pfad + CASE WHEN d.wert < z.grenzwert THEN 0 ELSE 1 END,
           z.id, z.klasse, z.attribut, z.grenzwert
    FROM ziel z JOIN daten_lang d ON d.id = z.id AND d.attribut = z.attribut)
),
knoten AS (
    SELECT pfad, COUNT(*) AS anzahl, MODE() WITHIN GROUP (ORDER BY klasse) AS klasse
    FROM rek GROUP BY pfad
),
splits AS (                                          -- the split is stored in the children
    SELECT pfad >> 1 AS pfad, MIN(attribut) AS attribut, MIN(grenzwert) AS grenzwert
    FROM rek WHERE pfad > 1 GROUP BY pfad >> 1
)
SELECT k.pfad, s.attribut, s.grenzwert, k.anzahl, k.klasse   -- attribut IS NULL <=> leaf
FROM knoten k LEFT JOIN splits s ON s.pfad = k.pfad
ORDER BY k.pfad;
