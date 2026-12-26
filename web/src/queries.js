// Builds the SQL statements of the web interface. The training and inference queries themselves are
// ../sql/train.sql and ../sql/inference.sql. As in run_dt.py, the feature list and the maximum depth are
// replaced; in addition, the identifiers are translated to the names used in the paper (english()).
// Used by the browser (main.js) and by Node.js (test.mjs).

export const quote = (name) => `"${name.replaceAll('"', '""')}"`;
export const literal = (text) => `'${text.replaceAll("'", "''")}'`;

// Column of table Data that holds a feature; ID and Class are taken.
export const column = (feature) => quote(/^(id|class)$/i.test(feature) ? feature + "_" : feature);

export const ENGLISH = {
  Daten: "Data", Klasse: "Class", daten_lang: "long", attribut: "attr", wert: "val", rek: "rec", pfad: "path",
  klasse: "class", grenzwert: "thr", aktiv: "active", gezaehlt: "counted", laufend: "running", naechster: "next",
  kandidaten: "candidates", entropie: "entropy", bester: "best", rang: "rank", ziel: "target", knoten: "nodes",
  anzahl: "n", baum: "tree", lauf: "walk", vorhersage: "prediction",
};
export const english = (sql) => sql.replace(new RegExp(`\\b(${Object.keys(ENGLISH).join("|")})\\b`, "g"), (word) => ENGLISH[word]);

function replaceOnce(sql, pattern, replacement) {
  if (!pattern.test(sql)) throw new Error(`SQL file does not contain ${pattern}`);
  return sql.replace(pattern, replacement); // a function, as names may contain $
}

function insertFeatures(sql, features) {
  const pivot = features
    .map((f) => `    SELECT ID, ${literal(f)}, ${column(f)} FROM Data`)
    .join(" UNION ALL\n");
  return replaceOnce(english(sql), /(long\(id, attr, val\) AS \(\n)[^]*?(\n\),)/, (_, a, b) => a + pivot + b)
    .trim()
    .replace(/;$/, "");
}

export function trainQuery(sql, features, depth) {
  return replaceOnce(insertFeatures(sql, features), /path < 1048576 +(-- max\. depth).*/,
    (_, comment) => `path < ${2n ** BigInt(depth)}  ${comment} ${depth} = 2^${depth}`);
}

export const inferenceQuery = insertFeatures;

// Inference for a single tuple: a CTE named Data hides the table.
export function classifyQuery(sql, features, values) {
  const row = values.map((v) => `${v}::DOUBLE`).join(", ");
  return insertFeatures(sql, features).replace("WITH RECURSIVE", (m) =>
    `${m}\nData(ID, ${features.map(column).join(", ")}) AS (\n    VALUES (1, ${row})\n),`);
}

// Text stays text: DuckDB would read yes and no as BOOLEAN and show them as true and false.
export const readCsv = (name) => `read_csv(${literal(name)}, sample_size = -1,
    auto_type_candidates = ['BIGINT', 'DOUBLE', 'VARCHAR'],
    nullstr = ['', 'NA', 'N/A', 'NaN', 'nan', 'NULL', 'null', '?'])`;

// input: the file as read. Data: what the queries expect, without incomplete rows.
// booleans: names of the text columns that contain only yes/no, true/false and the like
export function prepareQuery(features, klass, booleans = new Set()) {
  const numbers = features.map((f) => `${quote(f)}${booleans.has(f) ? "::BOOLEAN" : ""}::DOUBLE`);
  return `CREATE OR REPLACE TABLE Data AS
SELECT rowid + 1 AS ID,
${features.map((f, i) => `       ${numbers[i]} AS ${column(f)},\n`).join("")}       ${quote(klass)}::TEXT AS Class
FROM input
WHERE ${quote(klass)} IS NOT NULL
${numbers.map((n) => `  AND isfinite(${n})`).join("\n")}`;
}

// ---------------------------------------------------------------- the parts of the statements

// Every part starts at the line that matches. The titles explain the statement next to its code.
const TRAINING = [
  ["long", /^WITH RECURSIVE$/, "Unpivot the features", "One row per tuple and feature, so that one query handles any number of features."],
  ["rec", /^rec\(/, "Start with all tuples in the root", "One relation holds both the tuples and the tree: each row says in which node a tuple is and which split of the parent led there. The root is 1, the children of p are 2p and 2p + 1."],
  ["active", /^    \(WITH active AS/, "Take the tuples of the current level", "The recursion sees only the rows of the previous iteration, which is one level of the tree."],
  ["counted", /^    counted AS/, "Count per class", "For each tuple: k tuples of its class have a smaller or equal value, nc are in the node."],
  ["delta", /^    delta AS/, "Entropy change per tuple", "Moving a tuple from right to left changes only the count of its own class. Pure nodes stop here."],
  ["running", /^    running AS/, "Running sums", "Summing the changes in the order of the values gives the entropy on both sides of every threshold."],
  ["candidates", /^    candidates AS/, "Rate every threshold", "The weighted entropy of both sides, between each pair of distinct values."],
  ["best", /^    best AS/, "Rank the splits of each node", "The split with the lowest entropy has rank 1."],
  ["target", /^    target AS/, "Attach the best split to the tuples", "Every tuple learns the split of its node."],
  ["descend", /^    SELECT 2 \* z\.path/, "Move the tuples to the children", "Left if the value is below the threshold, else right. These rows are the input of the next iteration."],
  ["nodes", /^nodes AS/, "Collect the nodes", "After the recursion: number of tuples and majority class per path."],
  ["splits", /^splits AS/, "Collect the splits", "The split of node p is stored in the rows of its children."],
  ["tree", /^SELECT k\.path/, "Return the tree", "One row per node. A leaf has no attr."],
];
const INFERENCE = [
  ["tuple", /^WITH RECURSIVE$/, "The tuple to classify", "The values set in the form. They take the place of table Data."],
  ["long", /^long\(/, "Unpivot the features", "As in the training."],
  ["walk", /^walk\(/, "Walk down the tree", "Each iteration moves the tuple one level down."],
  ["prediction", /^SELECT l\.id/, "Read the class of the leaf", "The walk ends where the tree has no further split."],
];
/** The parts that make up one iteration of the training. */
export const ITERATION = ["active", "counted", "delta", "running", "candidates", "best", "target", "descend"];

function split(sql, parts) {
  const lines = sql.split("\n");
  const starts = parts.map(([id, pattern]) => {
    const at = lines.findIndex((line) => pattern.test(line));
    if (at < 0) throw new Error(`Part ${id} not found in the statement`);
    return at;
  });
  return parts.map(([id, , title, text], i) => ({
    id, title, text, sql: lines.slice(starts[i], starts[i + 1] ?? lines.length).join("\n"),
  }));
}
export const trainingParts = (training) => split(training, TRAINING);
export const inferenceParts = (inference) => split(inference, INFERENCE);

const prefix = (path) => `starts_with(bin(l.path), '${path.toString(2)}')`;

/**
 * Head of a query that applies the original text of one iteration to the tuples of a single node.
 * parent: {attr, thr}, the split that led to the node, or null for the root.
 */
function iterationOf(training, path, parent) {
  const parts = Object.fromEntries(trainingParts(training).map((part) => [part.id, part.sql]));
  const body = ITERATION.slice(0, -1).map((id) => parts[id]).join("\n").replace("(WITH active", "active");
  return `${parts.long}
rec(path, id, class, attr, thr) AS (
    SELECT ${path}::BIGINT, l.id, d.Class, ${parent ? literal(parent.attr) : "NULL::TEXT"}, ${parent ? parent.thr : "NULL"}::DOUBLE
    FROM leaf l JOIN Data d ON d.ID = l.id WHERE ${prefix(path)}
),
${body}
`;
}

const ORDER = {
  long: "id, attr", rec: "id", active: "id", counted: "attr, val, k", delta: "attr, val", running: "attr, val",
  candidates: "entropy, attr, thr", best: "rank", target: "id",
};
/** Result of one part of the training query for the tuples of one node; column _total counts all rows. */
export function partQuery(training, id, path, parent, limit) {
  const tail = ` LIMIT ${limit}`;
  if (id === "tree") return `SELECT *, COUNT(*) OVER () AS _total FROM tree ORDER BY path${tail}`;
  if (id === "nodes") return `SELECT path, n, class, COUNT(*) OVER () AS _total FROM tree ORDER BY path${tail}`;
  if (id === "splits") return `SELECT path, attr, thr, COUNT(*) OVER () AS _total FROM tree WHERE attr IS NOT NULL ORDER BY path${tail}`;
  const head = iterationOf(training, path, parent);
  if (id === "descend") {
    const last = trainingParts(training).find((part) => part.id === id).sql.replace(/\)\n\),[^]*$/, "");
    return `${head},\nnext_level(path, id, class, attr, thr) AS (\n${last})
SELECT *, COUNT(*) OVER () AS _total FROM next_level ORDER BY id${tail}`;
  }
  const filter = id === "long" ? " WHERE id IN (SELECT id FROM rec)" : "";
  return `${head}SELECT *, COUNT(*) OVER () AS _total FROM ${id}${filter} ORDER BY ${ORDER[id]}${tail}`;
}
export function walkQuery(classify, id) {
  const parts = inferenceParts(classify), last = parts.pop();
  if (id === "prediction") return classify;
  return `${parts.map((part) => part.sql).join("\n")}\nSELECT * FROM ${id === "tuple" ? "Data" : id}`;
}

/** Weighted entropy of the thresholds of a node, reduced to the lowest value in up to 300 sections per feature. */
export const entropyQuery = (training, path, parent) => `${iterationOf(training, path, parent)}
SELECT attr, arg_min(thr, entropy) AS thr, MIN(entropy) / 1e9 AS entropy
FROM (SELECT attr, thr, entropy, NTILE(300) OVER (PARTITION BY attr ORDER BY thr) AS section FROM candidates)
GROUP BY attr, section ORDER BY attr, thr`;

/** Values of up to limit tuples of a node, one row per tuple and feature. */
export const valuesQuery = (training, path, parent, limit) => `${iterationOf(training, path, parent)}
SELECT l.attr, l.val, a.class FROM (FROM rec ORDER BY hash(id) LIMIT ${limit}) a JOIN long l ON l.id = a.id`;

// Class counts of all nodes: every ancestor of a leaf is a prefix of its path.
export const distributionQuery = `
SELECT path >> level AS path, class, SUM(n)::INTEGER AS n
FROM (SELECT l.path, d.Class AS class, COUNT(*) AS n
      FROM leaf l JOIN Data d ON d.ID = l.id GROUP BY ALL), range(63) e(level)
WHERE path >> level > 0
GROUP BY ALL`;

export const rowsQuery = (path, limit) => `
SELECT d.* FROM Data d JOIN leaf l ON l.id = d.ID
WHERE ${prefix(path)}
ORDER BY d.ID LIMIT ${limit}`;

/** Two features of up to limit tuples with their leaf, for the scatter plot. */
export const pointsQuery = (x, y, limit) => `
SELECT d.${column(x)} AS x, d.${column(y)} AS y, d.Class AS class, l.path
FROM Data d JOIN leaf l ON l.id = d.ID ORDER BY hash(d.ID) LIMIT ${limit}`;

// Arrow result -> array of objects
export const rows = (table) => table.toArray().map((r) => r.toJSON());
