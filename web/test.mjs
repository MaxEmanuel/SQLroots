// npm test: compares the trees of DuckDB-Wasm node by node with the brute-force implementation in
// ../tests/test_reference.py (needs python3) and checks inference and class counts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { test } from "node:test";
import * as sql from "./src/queries.js";

const require = createRequire(import.meta.url);
const root = new URL("..", import.meta.url).pathname;
const read = (file) => readFileSync(root + file, "utf8");
const trainSql = read("sql/train.sql"), inferenceSql = read("sql/inference.sql");

const blocking = require.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs");
const duckdb = require(blocking);
const bundle = (name) => ({ mainModule: `${dirname(blocking)}/duckdb-${name}.wasm`, mainWorker: "" });
const db = await duckdb.createDuckDB({ mvp: bundle("mvp"), eh: bundle("eh") }, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
await db.instantiate(() => {});
const connection = db.connect();
const query = (text) => sql.rows(connection.query(text));

/** Small linear congruential generator, so that failures can be reproduced. */
function random(seed) {
  let state = seed + 1;
  return (n) => (state = (state * 48271) % 2147483647) % n;
}

const iris = read("data/iris.csv").trim().split("\n").map((line) => line.split(","));
const cases = [0, 3, 20].map((depth) => ({
  name: "iris", depth, features: iris[0].slice(1, -1), rows: iris.slice(1).map((r) => [...r.slice(0, -1).map(Number), r.at(-1)]),
}));
for (let seed = 0; seed < 8; seed++) {
  const next = random(seed), classes = 1 + (seed % 4), values = [3, 10, 1000][seed % 3];
  cases.push({
    name: `random ${seed}`, depth: 20,
    features: ["x", "it's $& \"quoted\"", "Klasse"], // names that need care
    rows: Array.from({ length: [50, 150, 300][next(3)] }, (_, i) =>
      [i + 1, next(values) / 7, next(values) / 7, next(values) / 7, "ABCD"[next(classes)]]),
  });
}
const references = JSON.parse(execFileSync("python3", ["-c", `
import json, sys
sys.path.insert(0, sys.argv[1] + "tests")
from test_reference import reference
print(json.dumps([{p: [a, t, n, sorted(modes)] for p, (a, t, n, modes) in reference(c["rows"], c["features"], c["depth"]).items()}
                  for c in json.load(sys.stdin)]))`, root], { input: JSON.stringify(cases), encoding: "utf8" }));

function load(features, rows, klass) {
  const columns = features.map((f) => `${sql.quote(f)} DOUBLE`);
  query(`CREATE OR REPLACE TABLE eingabe (${columns}, ${sql.quote(klass)} TEXT)`);
  const text = (v) => (v === null ? "NULL" : typeof v === "number" ? v : sql.literal(v));
  query(`INSERT INTO eingabe VALUES ${rows.map((r) => `(${r.map(text)})`)}`);
  query(sql.prepareQuery(features, klass));
}
function train(features, depth) {
  query(`CREATE OR REPLACE TABLE baum AS ${sql.trainQuery(trainSql, features, depth)}`);
  query(`CREATE OR REPLACE TABLE blatt AS ${sql.inferenceQuery(inferenceSql, features)}`);
  return new Map(query("FROM baum").map((node) => [node.pfad, node]));
}

cases.forEach(({ name, depth, features, rows }, i) => test(`${name}, depth ${depth}`, () => {
  load(features, rows.map((r) => r.slice(1)), "class");
  const tree = train(features, depth), expected = references[i];
  assert.deepEqual([...tree.keys()].map(String).sort(), Object.keys(expected).sort());
  for (const [path, { attribut, grenzwert, anzahl, klasse }] of tree) {
    const [a, t, n, modes] = expected[path];
    assert.equal(attribut, a);
    assert.equal(Number(anzahl), n);
    assert.ok(modes.includes(klasse));
    assert.ok(t === null ? grenzwert === null : Math.abs(grenzwert - t) < 1e-9);
  }
  // rows of a node, found by walking down the tree in JavaScript
  const members = new Map([...tree.keys()].map((path) => [path, []]));
  for (const row of rows) {
    let path = 1n;
    for (;;) {
      members.get(path).push(row);
      const { attribut, grenzwert } = tree.get(path);
      if (!attribut) break;
      path = 2n * path + (row[1 + features.indexOf(attribut)] < grenzwert ? 0n : 1n);
    }
  }
  const counted = query(sql.distributionQuery);
  for (const { pfad, klasse, anzahl } of counted) {
    assert.equal(anzahl, members.get(pfad).filter((r) => r.at(-1) === klasse).length);
  }
  assert.equal(counted.reduce((sum, c) => sum + c.anzahl, 0), [...members.values()].flat().length);
  const last = [...tree.keys()].at(-1);
  assert.deepEqual(query(sql.rowsQuery(last, 1000)).map((r) => Number(r.ID)), members.get(last).map((r) => r[0]));
  for (const row of rows.slice(0, 5)) {
    const [{ pfad, vorhersage }] = query(sql.classifyQuery(inferenceSql, features, row.slice(1, -1)));
    assert.ok(members.get(pfad).includes(row));
    assert.equal(vorhersage, tree.get(pfad).klasse);
  }
}));

test("rows with missing values are left out, IDs are row numbers", () => {
  load(["a", "b"], [[1, 1, "x"], [null, 2, "x"], [3, 3, null], [4, 4, "y"]], "class");
  assert.deepEqual(query("SELECT ID::INTEGER AS id FROM Daten").map((r) => r.id), [1, 4]);
  assert.equal(train(["a", "b"], 20).size, 3);
});
