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
// the examples of the web interface, complete rows and numeric columns only
for (const [name, depth] of [["weather", 20], ["penguins", 20], ["wine", 20], ["breast_cancer", 2]]) {
  const [head, ...body] = read(`web/examples/${name}.csv`).trim().split("\n").map((line) => line.split(","));
  const numeric = head.flatMap((_, i) => (i < head.length - 1 && body.every((r) => r[i] === "NA" || !Number.isNaN(Number(r[i]))) ? [i] : []));
  cases.push({
    name, depth, features: numeric.map((i) => head[i]),
    rows: body.map((r) => [...numeric.map((j) => Number(r[j])), r.at(-1)])
      .filter((r) => !r.some(Number.isNaN)).map((r, i) => [i + 1, ...r]),
  });
}
for (let seed = 0; seed < 8; seed++) {
  const next = random(seed), classes = 1 + (seed % 4), values = [3, 10, 1000][seed % 3];
  cases.push({
    name: `random ${seed}`, depth: 20,
    features: ["x", "it's $& \"quoted\"", "Class"], // names that need care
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
  query(`CREATE OR REPLACE TABLE input (${columns}, ${sql.quote(klass)} TEXT)`);
  const text = (v) => (v === null ? "NULL" : typeof v === "number" ? v : sql.literal(v));
  query(`INSERT INTO input VALUES ${rows.map((r) => `(${r.map(text)})`)}`);
  query(sql.prepareQuery(features, klass));
}
function train(features, depth) {
  query(`CREATE OR REPLACE TABLE tree AS ${sql.trainQuery(trainSql, features, depth)}`);
  query(`CREATE OR REPLACE TABLE leaf AS ${sql.inferenceQuery(inferenceSql, features)}`);
  return new Map(query("FROM tree").map((node) => [node.path, node]));
}

cases.forEach(({ name, depth, features, rows }, i) => test(`${name}, depth ${depth}`, () => {
  load(features, rows.map((r) => r.slice(1)), "label");
  const tree = train(features, depth), expected = references[i];
  assert.deepEqual([...tree.keys()].map(String).sort(), Object.keys(expected).sort());
  for (const [path, { attr, thr, n: size, class: label }] of tree) {
    const [a, t, n, modes] = expected[path];
    assert.equal(attr, a);
    assert.equal(Number(size), n);
    assert.ok(modes.includes(label));
    assert.ok(t === null ? thr === null : Math.abs(thr - t) < 1e-9);
  }
  // rows of a node, found by walking down the tree in JavaScript
  const members = new Map([...tree.keys()].map((path) => [path, []]));
  for (const row of rows) {
    let path = 1n;
    for (;;) {
      members.get(path).push(row);
      const { attr, thr } = tree.get(path);
      if (!attr) break;
      path = 2n * path + (row[1 + features.indexOf(attr)] < thr ? 0n : 1n);
    }
  }
  const counted = query(sql.distributionQuery);
  for (const { path, class: label, n } of counted) {
    assert.equal(n, members.get(path).filter((r) => r.at(-1) === label).length);
  }
  assert.equal(counted.reduce((sum, c) => sum + c.n, 0), [...members.values()].flat().length);
  const last = [...tree.keys()].at(-1);
  assert.deepEqual(query(sql.rowsQuery(last, 1000)).map((r) => Number(r.ID)), members.get(last).map((r) => r[0]));
  for (const row of rows.slice(0, 5)) {
    const [{ path, prediction }] = query(sql.classifyQuery(inferenceSql, features, row.slice(1, -1)));
    assert.ok(members.get(path).includes(row));
    assert.equal(prediction, tree.get(path).class);
  }
}));

test("rows with missing values are left out, IDs are row numbers", () => {
  load(["a", "b"], [[1, 1, "x"], [null, 2, "x"], [3, 3, null], [4, 4, "y"]], "class");
  assert.deepEqual(query("SELECT ID::INTEGER AS id FROM Data").map((r) => r.id), [1, 4]);
  assert.equal(train(["a", "b"], 20).size, 3);
});

// The page shows intermediate results by applying the text of one iteration to the tuples of one node.
// This must give the split that the recursion found, for every node.
cases.filter(({ name, depth }) => depth && !/[4-7]$/.test(name)).forEach(({ name, depth, features, rows }) => test(`parts for single nodes: ${name}, depth ${depth}`, () => {
  load(features, rows.map((r) => r.slice(1)), "label");
  const tree = train(features, depth), training = sql.trainQuery(trainSql, features, depth);
  for (const [path, node] of tree) {
    const parent = path > 1n ? tree.get(path >> 1n) : null;
    const run = (id) => query(sql.partQuery(training, id, path, parent, 1000));
    assert.equal(run("active").length, path < 2n ** BigInt(depth) ? Number(node.n) : 0); // no tuples below the last level
    const [best] = run("best"), next = run("descend");
    assert.equal(best?.attr ?? null, node.attr);
    assert.equal(best?.thr ?? null, node.thr);
    const curve = query(sql.entropyQuery(training, path, parent));
    assert.equal(curve.length > 0, node.attr !== null);
    if (!node.attr) continue;
    for (const child of [2n * path, 2n * path + 1n]) {
      assert.equal(next.filter((r) => r.path === child).length, Number(tree.get(child).n));
    }
    // the split has the lowest entropy of all thresholds
    assert.equal(Math.min(...curve.map((c) => c.entropy)), Number(run("candidates")[0].entropy) / 1e9);
  }
}));

test("the parts are the complete statement, in English", () => {
  const { features, rows } = cases[2];
  load(features, rows.map((r) => r.slice(1)), "label");
  const training = sql.trainQuery(trainSql, features, 20);
  train(features, 20);
  const statement = training.slice(training.indexOf("WITH RECURSIVE\nlong("));
  assert.equal(sql.trainingParts(training).map((part) => part.sql).join("\n"), statement);
  const classify = sql.classifyQuery(inferenceSql, features, [5, 3, 4.9, 1.6]);
  for (const text of [training, classify]) {
    assert.doesNotMatch(text, new RegExp(`\\b(${Object.keys(sql.ENGLISH).join("|")})\\b`));
  }
  for (const { id } of sql.trainingParts(training)) assert.ok(query(sql.partQuery(training, id, 1n, null, 5)).length);
  const walk = query(sql.walkQuery(classify, "walk")).map((r) => r.path);
  assert.deepEqual(walk, walk.map((_, i) => walk.at(-1) >> BigInt(walk.length - 1 - i)));
  for (const { id } of sql.inferenceParts(classify)) assert.ok(query(sql.walkQuery(classify, id)).length);
});

test("text columns keep their text, yes and no can be a feature or the class", () => {
  db.registerFileText("weather.csv", read("web/examples/weather.csv"));
  query(`CREATE OR REPLACE TABLE input AS FROM ${sql.readCsv("weather.csv")}`);
  query(sql.prepareQuery(["temperature", "windy"], "play", new Set(["windy"])));
  assert.deepEqual(query("SELECT DISTINCT Class AS c FROM Data ORDER BY 1").map((r) => r.c), ["no", "yes"]);
  assert.deepEqual(query("SELECT DISTINCT windy AS w FROM Data ORDER BY 1").map((r) => r.w), [0, 1]);
});
