// Builds the SQL statements of the web interface. The training and inference queries themselves
// are ../sql/train.sql and ../sql/inference.sql; as in run_dt.py, only the feature list and the
// maximum depth are replaced. Used by the browser (main.js) and by Node.js (test.mjs).

export const quote = (name) => `"${name.replaceAll('"', '""')}"`;
export const literal = (text) => `'${text.replaceAll("'", "''")}'`;

// Column of table Daten that holds a feature; ID and Klasse are taken.
export const column = (feature) => quote(/^(id|klasse)$/i.test(feature) ? feature + "_" : feature);

function replaceOnce(sql, pattern, replacement) {
  if (!pattern.test(sql)) throw new Error(`SQL file does not contain ${pattern}`);
  return sql.replace(pattern, replacement); // a function, as names may contain $
}

function insertFeatures(sql, features) {
  const pivot = features
    .map((f) => `    SELECT ID, ${literal(f)}, ${column(f)} FROM Daten`)
    .join(" UNION ALL\n");
  return replaceOnce(sql, /(daten_lang\(id, attribut, wert\) AS \(\n)[^]*?(\n\),)/, (_, a, b) => a + pivot + b)
    .trim()
    .replace(/;$/, "");
}

export function trainQuery(sql, features, depth) {
  return replaceOnce(insertFeatures(sql, features), /pfad < 1048576 +(-- max\. depth).*/,
    (_, comment) => `pfad < ${2n ** BigInt(depth)}  ${comment} ${depth} = 2^${depth}`);
}

export const inferenceQuery = insertFeatures;

// Inference for a single tuple: a CTE named Daten hides the table.
export function classifyQuery(sql, features, values) {
  const row = values.map((v) => `${v}::DOUBLE`).join(", ");
  return insertFeatures(sql, features).replace("WITH RECURSIVE", (m) =>
    `${m}\nDaten(ID, ${features.map(column).join(", ")}) AS (VALUES (1, ${row})),`);
}

// eingabe: the file as read. Daten: what the queries expect, without incomplete rows.
export function prepareQuery(features, klass) {
  const numbers = features.map((f) => `${quote(f)}::DOUBLE`);
  return `CREATE OR REPLACE TABLE Daten AS
SELECT rowid + 1 AS ID,
${features.map((f, i) => `       ${numbers[i]} AS ${column(f)},\n`).join("")}       ${quote(klass)}::TEXT AS Klasse
FROM eingabe
WHERE ${quote(klass)} IS NOT NULL
${numbers.map((n) => `  AND isfinite(${n})`).join("\n")}`;
}

// Class counts of all nodes: every ancestor of a leaf is a prefix of its path.
export const distributionQuery = `
SELECT pfad >> ebene AS pfad, klasse, SUM(anzahl)::INTEGER AS anzahl
FROM (SELECT b.pfad, d.Klasse AS klasse, COUNT(*) AS anzahl
      FROM blatt b JOIN Daten d ON d.ID = b.id GROUP BY ALL), range(63) e(ebene)
WHERE pfad >> ebene > 0
GROUP BY ALL`;

export const rowsQuery = (path, limit) => `
SELECT d.* FROM Daten d JOIN blatt b ON b.id = d.ID
WHERE starts_with(bin(b.pfad), '${path.toString(2)}')
ORDER BY d.ID LIMIT ${limit}`;

// Arrow result -> array of objects
export const rows = (table) => table.toArray().map((r) => r.toJSON());
