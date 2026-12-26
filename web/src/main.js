import iris from "../../data/iris.csv?raw";
import trainSql from "../../sql/train.sql?raw";
import inferenceSql from "../../sql/inference.sql?raw";
import { Cancelled, openEngine } from "./engine.js";
import * as sql from "./queries.js";
import { TreeView, count, format } from "./tree.js";

const $ = (id) => document.getElementById(id);
const COLOURS = 8, ROWS_SHOWN = 100, NODES_SHOWN = 500;

/** Creates an element; strings are always inserted as text, never as markup. */
function el(name, attributes = {}, ...children) {
  const element = document.createElement(name);
  for (const [key, value] of Object.entries(attributes)) {
    if (key in element) element[key] = value;
    else element.setAttribute(key, value);
  }
  element.append(...children);
  return element;
}

let engine;
let columns = [];                     // of the loaded file: {name, numeric, unique, distinct}
let rowsRead = 0;
let model = null;                     // the trained tree: {features, nodes, ranges, values}
let request = 0;                      // number of the latest training, older ones are outdated

const view = new TreeView($("tree"), $("tip"), showNode);

// ---------------------------------------------------------------- data

const examples = {
  iris: () => engine.load(new File([iris], "iris.csv")),
  // the synthetic data of bench/bench.py: class A iff x0 + x1 > 1, 5 % label noise, x2 and x3 are noise
  diagonal: () => engine.query(`SELECT setseed(0.42);
    CREATE OR REPLACE TABLE eingabe AS
    WITH uniform AS MATERIALIZED (
      SELECT round(random(), 4) AS x0, round(random(), 4) AS x1, round(random(), 4) AS x2, round(random(), 4) AS x3,
             random() AS r FROM range(2000))
    SELECT x0, x1, x2, x3, CASE WHEN (x0 + x1 > 1) != (r < 0.05) THEN 'A' ELSE 'B' END AS class FROM uniform`),
};

async function load(read, label) {
  const mine = ++request;
  engine.cancel();
  report("");
  $("notice").textContent = "";
  busy(`Reading ${label}`);
  columns = [];
  try {
    await read();
    const described = await engine.query("DESCRIBE eingabe");
    const stats = described.map(({ column_name: c }, i) => `COUNT(DISTINCT ${sql.quote(c)})::DOUBLE AS d${i}`);
    const [result] = await engine.query(`SELECT COUNT(*)::DOUBLE AS n, ${stats} FROM eingabe`);
    if (mine !== request) return;
    rowsRead = result.n;
    if (!rowsRead) throw new Error("The file contains no rows.");
    if (described.length < 2) throw new Error("The file has only one column. A class and at least one feature are needed.");
    columns = described.map(({ column_name: name, column_type: type }, i) => ({
      name,
      numeric: /^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|FLOAT|DOUBLE|DECIMAL.*|BOOLEAN)$/.test(type),
      unique: /INT/.test(type) && result[`d${i}`] === rowsRead && (i === 0 || /^(id|index)$/i.test(name)),
      distinct: result[`d${i}`],
    }));
    $("class").replaceChildren(...columns.map(({ name }) => el("option", { value: name }, name)));
    $("class").value = columns.at(-1).name; // as in run_dt.py
    listFeatures();
    await train();
  } catch (error) {
    if (mine !== request) return;
    if (!columns.length) {
      $("class").replaceChildren();
      $("features").replaceChildren();
    }
    fail(error);
  }
}

function listFeatures() {
  const klass = $("class").value;
  $("features").replaceChildren(...columns.filter((c) => c.name !== klass).map((c) => {
    const note = !c.numeric ? "not numeric" : c.unique ? "looks like an ID" : "";
    const box = el("input", { type: "checkbox", value: c.name, checked: !note, disabled: !c.numeric });
    return el("li", {}, el("label", {}, box, el("span", {}, c.name), note && el("small", {}, note)));
  }));
}

// ---------------------------------------------------------------- training

async function train() {
  const mine = ++request;
  engine.cancel();
  report("");
  const klass = $("class").value, depth = Number($("depth").value);
  const features = [...$("features").querySelectorAll("input:checked")].map((box) => box.value);
  if (!features.length) return fail(new Error("Select at least one numeric feature."));
  busy("Training");
  try {
    const prepare = sql.prepareQuery(features, klass);
    const training = sql.trainQuery(trainSql, features, depth);
    const inference = sql.inferenceQuery(inferenceSql, features);
    await engine.query(prepare);
    const [{ n }] = await engine.query("SELECT COUNT(*)::DOUBLE AS n FROM Daten");
    if (mine !== request) return;
    if (!n) throw new Error("No row has a value in the class and in all selected features.");
    const start = performance.now();
    await engine.run(`CREATE OR REPLACE TABLE baum AS ${training}`);
    const seconds = (performance.now() - start) / 1000;
    await engine.run(`CREATE OR REPLACE TABLE blatt AS ${inference}`);
    const tree = await engine.query("SELECT pfad, attribut, grenzwert, anzahl::DOUBLE AS anzahl, klasse FROM baum ORDER BY pfad");
    const counts = await engine.query(sql.distributionQuery);
    const names = await engine.query("SELECT Klasse AS klasse FROM Daten GROUP BY ALL ORDER BY COUNT(*) DESC, Klasse");
    const [stats] = await engine.query(`SELECT ${features.map((f, i) => `
      MIN(${sql.column(f)}) AS min${i}, MAX(${sql.column(f)}) AS max${i}, MEDIAN(${sql.column(f)}) AS mid${i}`)} FROM Daten`);
    if (mine !== request) return;

    const nodes = new Map(tree.map((node) => [node.pfad, { ...node, counts: new Map() }]));
    for (const { pfad, klasse, anzahl } of counts) nodes.get(pfad).counts.set(klasse, anzahl);
    model = {
      nodes, features, rows: n,
      classes: classKeys(names.map((c) => c.klasse)),
      ranges: features.map((_, i) => [stats[`min${i}`], stats[`max${i}`]]),
      values: features.map((_, i) => stats[`mid${i}`]),
    };
    showModel(seconds);
    setCode("panel-train", `-- eingabe: the file as read, Daten: the rows used for training\n${prepare};\n\n${training};`);
    setCode("panel-infer", `-- baum: the result of the training query\n${inference};`);
    await classify({ reveal: false }); // a new tree is shown from its root
  } catch (error) {
    if (mine === request) fail(error);
  }
}

/** The most frequent classes have a colour of their own; with more than 8 the rest shares a grey. */
function classKeys(names) {
  const own = names.length > COLOURS ? COLOURS - 1 : names.length;
  const keys = new Map(names.map((name, i) => [name, i < own ? `c${i}` : "other"]));
  return {
    names, own,
    key: (name) => keys.get(name),
    // [colour key, rows] in a fixed order
    group(counts) {
      const sums = new Map();
      for (const name of names) {
        if (counts.has(name)) sums.set(keys.get(name), (sums.get(keys.get(name)) ?? 0) + counts.get(name));
      }
      return [...sums];
    },
  };
}

function showModel(seconds) {
  const { nodes, classes, rows } = model;
  const all = [...nodes.values()], leaves = all.filter((node) => !node.attribut);
  const correct = leaves.reduce((sum, leaf) => sum + leaf.counts.get(leaf.klasse), 0);
  const depth = Math.max(...all.map((node) => node.pfad.toString(2).length - 1));
  $("summary").textContent = [
    count(all.length, "node"), leaves.length === 1 ? "1 leaf" : `${leaves.length.toLocaleString("en")} leaves`, `depth ${depth}`,
    `${percent(correct / rows)} training accuracy`,
    seconds < 1 ? `${Math.round(1000 * seconds)} ms` : `${seconds.toFixed(1)} s`,
  ].join(", ");
  $("legend").replaceChildren(
    ...classes.names.slice(0, classes.own).map((name, i) => el("li", {}, el("i", { className: `c${i}` }), name)),
    ...(classes.own < classes.names.length
      ? [el("li", {}, el("i", { className: "other" }), `${classes.names.length - classes.own} other classes`)] : []));
  $("expand").hidden = false;
  document.body.classList.remove("busy", "empty");
  idle();
  const skipped = rowsRead - rows;
  $("notice").textContent = [
    skipped && `${count(skipped, "row")} with missing values left out.`,
    classes.names.length > 50 && `The class has ${classes.names.length.toLocaleString("en")} different values. Is it the right column?`,
  ].filter(Boolean).join(" ");
  view.show(nodes, classes);
  $("expand").hidden = view.closed.size === 0;
  listInputs();
  listNodes();
  showNode(1n);
}

function busy(text) {
  document.body.classList.add("busy");
  $("summary").textContent = text;
  $("train").textContent = "Cancel";
  $("train").disabled = false;
}

function idle() {
  document.body.classList.remove("busy");
  $("train").textContent = "Train";
  $("train").disabled = !columns.length;
}

function fail(error) {
  idle();
  $("summary").textContent = error instanceof Cancelled ? "Training cancelled" : "No tree for these settings";
  document.body.classList.add("empty"); // hides the previous tree, which does not belong to the settings
  if (!(error instanceof Cancelled)) report(error.message);
}

// rounded down, so that 100 % means all
const percent = (share) => `${Math.floor(1000 * share + 1e-9) / 10} %`;
const report = (text) => ($("error").textContent = text);

// ---------------------------------------------------------------- classification

function listInputs() {
  const used = new Set([...model.nodes.values()].map((node) => node.attribut));
  const boxes = [];
  model.features.forEach((name, i) => {
    if (!used.has(name)) return;
    const [min, max] = model.ranges[i];
    const step = 10 ** Math.floor(Math.log10((max - min) / 100));
    const slider = el("input", { type: "range", id: `slider-${i}`, min, max, step, tabIndex: -1, ariaHidden: "true" });
    const number = el("input", { type: "number", id: `value-${i}`, step: "any" });
    slider.addEventListener("input", () => change(i, Number(format(slider.valueAsNumber))));
    number.addEventListener("input", () => Number.isFinite(number.valueAsNumber) && change(i, number.valueAsNumber, true));
    boxes.push(el("div", {}, el("label", { htmlFor: number.id }, name), number, slider));
  });
  $("inputs").replaceChildren(...boxes);
  const unused = model.features.length - boxes.length;
  if (unused) $("inputs").append(el("p", { className: "hint" }, `${count(unused, "feature")} not used by this tree.`));
  setInputs();
}

function setInputs(typing) {
  model.values.forEach((value, i) => {
    if (!$(`value-${i}`)) return;
    if (i !== typing) $(`value-${i}`).value = format(value);
    $(`slider-${i}`).value = value;
  });
}

function change(i, value, typed) {
  model.values[i] = value;
  setInputs(typed ? i : undefined);
  classify();
}

let classifying = false, again = false;
async function classify({ actual, reveal = true } = {}) {
  if (classifying) return void (again = true); // while a slider moves, only the last position counts
  classifying = true;
  const current = model;
  try {
    const [{ pfad, vorhersage }] = await engine.query(sql.classifyQuery(inferenceSql, current.features, current.values));
    if (current !== model || document.body.classList.contains("busy")) return;
    const leaf = current.nodes.get(pfad), share = leaf.counts.get(vorhersage) / leaf.anzahl;
    view.follow(pfad);
    if (reveal) view.reveal(pfad);
    $("expand").hidden = view.closed.size === 0;
    $("prediction").replaceChildren(
      el("strong", {}, el("i", { className: current.classes.key(vorhersage) }), vorhersage),
      `Leaf with ${count(leaf.anzahl, "training row")}, ${percent(share)} of this class.`,
      actual === undefined ? "" : ` Actual class: ${actual}.`);
  } catch (error) {
    if (current === model) report(error.message);
  } finally {
    classifying = false;
    if (again) {
      again = false;
      classify();
    }
  }
}

async function takeRandomRow() {
  const current = model;
  const [row] = await engine.query("SELECT * FROM Daten USING SAMPLE 1 ROWS");
  if (current !== model) return;
  const names = Object.keys(row); // ID, features, Klasse
  model.values = names.slice(1, -1).map((name) => row[name]);
  setInputs();
  classify({ actual: row[names.at(-1)] });
}

// ---------------------------------------------------------------- details

function entropy(counts) {
  const n = [...counts.values()].reduce((a, b) => a + b, 0);
  return -[...counts.values()].reduce((sum, c) => sum + (c / n) * Math.log2(c / n), 0) || 0;
}

function table(head, body) {
  const cell = (value) => el("td", typeof value === "number" || typeof value === "bigint" ? { className: "number" } : {},
    value instanceof Node ? value : typeof value === "number" ? format(value) : String(value ?? ""));
  return el("div", { className: "scroll", tabIndex: 0 }, el("table", {},
    el("thead", {}, el("tr", {}, ...head.map((h) => el("th", { scope: "col" }, h)))),
    el("tbody", {}, ...body.map((row) => el("tr", {}, ...row.map(cell))))));
}

function conditions(path) {
  const result = [];
  for (let p = path; p > 1n; p >>= 1n) {
    const { attribut, grenzwert } = model.nodes.get(p >> 1n);
    result.unshift(`${attribut} ${p & 1n ? "≥" : "<"} ${format(grenzwert)}`);
  }
  return result;
}

async function showNode(path) {
  const { nodes, classes } = model, node = nodes.get(path), h = entropy(node.counts);
  const facts = [["Path", `${path.toString(2)} in binary = ${path}`], ["Entropy", `${h.toFixed(3)} bits`]];
  if (node.attribut) {
    const gain = [2n * path, 2n * path + 1n].map((p) => nodes.get(p))
      .reduce((rest, child) => rest - (child.anzahl / node.anzahl) * entropy(child.counts), h);
    facts.push(["Split", `${node.attribut} < ${node.grenzwert}`], ["Information gain", `${gain.toFixed(3)} bits`]);
  }
  const way = conditions(path);
  const shares = [...node.counts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([klass, n]) => el("li", {},
    el("span", {}, klass), el("span", { className: "track" }, el("i", { className: classes.key(klass), style: `width:${(100 * n) / node.anzahl}%` })),
    el("span", { className: "number" }, n.toLocaleString("en"))));
  if (node.counts.size > 12) shares.push(el("li", { className: "rest" }, `and ${node.counts.size - 12} more classes`));
  const sample = el("div", { className: "sample" });
  $("panel-node").replaceChildren(
    el("div", {},
      el("h2", {}, node.attribut ? (path === 1n ? "Root" : "Inner node") : `Leaf: ${node.klasse}`),
      el("p", { className: "rule" }, way.length ? way.join(" and ") : "All rows"),
      el("dl", {}, ...facts.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])),
      el("ul", { className: "shares" }, ...shares)),
    sample);
  const selected = model;
  const rows = await engine.query(sql.rowsQuery(path, ROWS_SHOWN)).catch(() => null);
  if (!rows?.length || selected !== model || !sample.isConnected) return;
  sample.append(
    el("h2", {}, node.anzahl > ROWS_SHOWN ? `First ${ROWS_SHOWN} of ${count(node.anzahl, "row")}` : `${count(node.anzahl, "row")} in this node`),
    table(["Row", ...model.features, $("class").value], rows.map(Object.values)));
}

function listNodes() {
  const nodes = [...model.nodes.values()];
  $("panel-all").replaceChildren(
    el("p", { className: "hint" }, "The result of the training query. The children of node p are 2p and 2p + 1; a leaf has no attribut."
      + (nodes.length > NODES_SHOWN ? ` First ${NODES_SHOWN} of ${nodes.length.toLocaleString("en")} nodes.` : "")),
    table(["pfad", "in binary", "attribut", "grenzwert", "anzahl", "klasse"], nodes.slice(0, NODES_SHOWN)
      .map((n) => [n.pfad, n.pfad.toString(2), n.attribut, n.grenzwert, n.anzahl, n.klasse])));
}

function setCode(panel, text) {
  // comments are set back, everything else is plain text
  $(panel).querySelector("pre").replaceChildren(...text.split(/(--.*)/).map((part) =>
    part.startsWith("--") ? el("span", {}, part) : part));
}

// ---------------------------------------------------------------- events

$("settings").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!document.body.classList.contains("busy")) return train();
  request++;
  engine.cancel();
  fail(new Cancelled());
});
$("example").addEventListener("change", (e) => {
  const name = e.target.value;
  if (name !== "file") load(examples[name], e.target.selectedOptions[0].text);
});
function openFile(file) {
  const option = $("example").querySelector("[value=file]");
  option.textContent = file.name;
  option.hidden = false;
  $("example").value = "file";
  load(() => engine.load(file), file.name);
}
$("file").addEventListener("change", (e) => {
  if (e.target.files[0]) openFile(e.target.files[0]);
  e.target.value = ""; // the same file can be opened again
});
addEventListener("dragover", (e) => {
  e.preventDefault();
  document.body.classList.add("drop");
});
addEventListener("dragleave", (e) => e.relatedTarget || document.body.classList.remove("drop"));
addEventListener("drop", (e) => {
  e.preventDefault();
  document.body.classList.remove("drop");
  if (engine && e.dataTransfer.files[0]) openFile(e.dataTransfer.files[0]);
});
$("class").addEventListener("change", () => {
  listFeatures();
  train();
});
$("features").addEventListener("change", train);
$("depth").addEventListener("input", (e) => ($("depth-value").textContent = e.target.value));
$("depth").addEventListener("change", train);
$("classify").addEventListener("submit", (e) => e.preventDefault());
$("random").addEventListener("click", () => model && takeRandomRow());
$("expand").addEventListener("click", () => {
  view.expandAll();
  $("expand").hidden = true;
});
$("zoom-in").addEventListener("click", () => view.scaleBy(1.3));
$("zoom-out").addEventListener("click", () => view.scaleBy(1 / 1.3));
$("fit").addEventListener("click", () => view.fit());

const tabs = [...document.querySelectorAll("[role=tab]")];
function openTab(tab) {
  for (const t of tabs) {
    t.setAttribute("aria-selected", t === tab);
    t.tabIndex = t === tab ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = t !== tab;
  }
}
tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => openTab(tab));
  tab.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(i + step + tabs.length) % tabs.length];
    openTab(next);
    next.focus();
  });
});
for (const button of document.querySelectorAll(".copy")) {
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.nextElementSibling.textContent);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(button.nextElementSibling);
      button.textContent = "Selected";
    }
    setTimeout(() => (button.textContent = "Copy"), 1500);
  });
}

// ---------------------------------------------------------------- start

try {
  const mb = (bytes) => (bytes / 1e6).toFixed(0);
  engine = await openEngine((loaded, total) => {
    $("engine").textContent = total >= loaded ? `Loading DuckDB, ${mb(loaded)} of ${mb(total)} MB` : `Loading DuckDB, ${mb(loaded)} MB`;
  });
  $("engine").textContent = `DuckDB ${engine.version} runs in this browser tab`;
  await load(examples.iris, "Iris");
} catch (error) {
  $("engine").textContent = "DuckDB could not be started";
  report(error.message);
}
