-- Inference with the tree of train.sql, stored as
--   table baum, e.g. CREATE TABLE baum AS <train.sql>; (see ../run_dt.py)
-- Walks all tuples down one level per iteration: p -> 2p or 2p + 1.
WITH RECURSIVE
daten_lang(id, attribut, wert) AS (
    SELECT ID, 'sepal_length', sepal_length FROM Daten
    UNION ALL SELECT ID, 'sepal_width', sepal_width FROM Daten
    UNION ALL SELECT ID, 'petal_length', petal_length FROM Daten
    UNION ALL SELECT ID, 'petal_width', petal_width FROM Daten
),
lauf(id, pfad) AS (
    SELECT ID, CAST(1 AS BIGINT) FROM Daten
  UNION ALL
    SELECT l.id, 2 * l.pfad + CASE WHEN d.wert < b.grenzwert THEN 0 ELSE 1 END
    FROM lauf l
    JOIN baum b       ON b.pfad = l.pfad             -- leaves: attribut is NULL, no match below
    JOIN daten_lang d ON d.id = l.id AND d.attribut = b.attribut
)
SELECT l.id, l.pfad, b.klasse AS vorhersage
FROM lauf l JOIN baum b ON b.pfad = l.pfad
WHERE b.attribut IS NULL
ORDER BY l.id;
