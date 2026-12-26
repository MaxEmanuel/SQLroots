import trainSql from "../../sql/train.sql?raw";
import inferenceSql from "../../sql/inference.sql?raw";
import { planeChart, splitCharts } from "./charts.js";
import { count, el, format, table } from "./dom.js";
import { Cancelled, openEngine } from "./engine.js";
import { examples } from "./examples.js";
import * as sql from "./queries.js";
import { markPart, showParts } from "./statements.js";
import { TreeView } from "./tree.js";

const $ = (id) => document.getElementById(id);
const COLOURS = 8, ROWS_SHOWN = 100, POINTS_SHOWN = 1500, VALUES_SHOWN = 200;

let engine;
let columns = [];     // of the loaded file: {name, numeric, boolean, unique}
let rowsRead = 0;
let loadSql = "";     // the statement that read the current data
let model = null;     // the trained tree and everything shown with it, see train()
let request = 0;      // number of the latest training, older ones are outdated
let part = null;      // the part of a statement whose result is shown

const view = new TreeView($("tree"), $("tip"), () => showDetails());

// ---------------------------------------------------------------- data

async function load({ label, before, sql: statement, file, content }) {
  const mine = ++request;
  engine.cancel();
  replay.stop();
  report("");
  $("notice").textContent = "";
  busy(`Reading ${label}`);
  columns = [];
  try {
    if (before) await engine.query(before);
    if (file) await engine.withFile(file, new Uint8Array(await new Blob([content]).arrayBuffer()), statement);
    else await engine.query(statement);
    const described = await engine.query("DESCRIBE input");
    const stats = described.map(({ column_name: name, column_type: type }, i) => `COUNT(DISTINCT ${sql.quote(name)})::DOUBLE AS d${i},
      ${type === "VARCHAR" ? `BOOL_AND(TRY_CAST(${sql.quote(name)} AS BOOLEAN) IS NOT NULL) FILTER (${sql.quote(name)} IS NOT NULL)` : "false"} AS b${i}`);
    const [result] = await engine.query(`SELECT COUNT(*)::DOUBLE AS n, ${stats} FROM input`);
    if (mine !== request) return;
    rowsRead = result.n;
    if (!rowsRead) throw new Error("The file contains no rows.");
    if (described.length < 2) throw new Error("The file has only one column. A class and at least one feature are needed.");
    loadSql = before ? `${before};\n\n${statement}` : statement; // the seed makes the points reproducible
    columns = described.map(({ column_name: name, column_type: type }, i) => ({
      name,
      boolean: Boolean(result[`b${i}`]),
      numeric: Boolean(result[`b${i}`]) || /^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|FLOAT|DOUBLE|DECIMAL.*|BOOLEAN)$/.test(type),
      unique: /INT/.test(type) && result[`d${i}`] === rowsRead && (i === 0 || /^(id|index)$/i.test(name)),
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
      countFeatures();
    }
    fail(error);
  }
}

function listFeatures() {
  const label = $("class").value;
  $("features").replaceChildren(...columns.filter((c) => c.name !== label).map((c) => {
    const note = !c.numeric ? "text" : c.unique ? "looks like an ID" : "";
    const box = el("input", { type: "checkbox", value: c.name, checked: !note, disabled: !c.numeric });
    return el("li", {}, el("label", {}, box, el("span", {}, c.name), note && el("small", {}, note)));
  }));
  countFeatures();
}

function countFeatures() {
  const boxes = [...$("features").querySelectorAll("input")];
  $("features-count").textContent = `${boxes.filter((box) => box.checked).length} of ${boxes.length}`;
}

// ---------------------------------------------------------------- training

async function train() {
  const mine = ++request;
  engine.cancel();
  replay.stop();
  report("");
  const label = $("class").value, limit = Number($("depth").value);
  const features = [...$("features").querySelectorAll("input:checked")].map((box) => box.value);
  if (!features.length) return fail(new Error("Select at least one numeric feature."));
  busy("Training");
  try {
    const prepare = sql.prepareQuery(features, label, new Set(columns.filter((c) => c.boolean).map((c) => c.name)));
    const training = sql.trainQuery(trainSql, features, limit);
    await engine.query(prepare);
    const [{ n }] = await engine.query("SELECT COUNT(*)::DOUBLE AS n FROM Data");
    if (mine !== request) return;
    if (!n) throw new Error("No row has a value in the class and in all selected features.");
    const start = performance.now();
    await engine.run(`CREATE OR REPLACE TABLE tree AS ${training}`);
    const seconds = (performance.now() - start) / 1000;
    await engine.run(`CREATE OR REPLACE TABLE leaf AS ${sql.inferenceQuery(inferenceSql, features)}`);
    const tree = await engine.query("SELECT path, attr, thr, n::DOUBLE AS n, class FROM tree ORDER BY path");
    const counts = await engine.query(sql.distributionQuery);
    const names = await engine.query("SELECT Class AS class FROM Data GROUP BY ALL ORDER BY COUNT(*) DESC, Class");
    const [stats] = await engine.query(`SELECT ${features.map((f, i) => `
      MIN(${sql.column(f)}) AS min${i}, MAX(${sql.column(f)}) AS max${i}, MEDIAN(${sql.column(f)}) AS mid${i}`)} FROM Data`);
    if (mine !== request) return;

    const nodes = new Map(tree.map((node) => [node.path, { ...node, counts: new Map() }]));
    for (const row of counts) nodes.get(row.path).counts.set(row.class, row.n);
    model = {
      nodes, features, label, prepare, training, seconds, rows: n,
      depth: Math.max(...tree.map((node) => depthOf(node.path))),
      classes: classKeys(names.map((c) => c.class)),
      ranges: features.map((_, i) => [stats[`min${i}`], stats[`max${i}`]]),
      values: features.map((_, i) => stats[`mid${i}`]),
      cache: new Map(),
    };
    showModel();
    await classify({ reveal: false }); // a new tree is shown from its root
  } catch (error) {
    if (mine === request) fail(error);
  }
}

const depthOf = (path) => path.toString(2).length - 1;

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

function showModel() {
  const { nodes, classes, rows, seconds } = model;
  const correct = [...nodes.values()].reduce((sum, node) => sum + (node.attr ? 0 : node.counts.get(node.class)), 0);
  $("summary").replaceChildren(`${count(nodes.size, "node")}, ${percent(correct / rows)} training accuracy`,
    el("span", {}, seconds < 1 ? `, ${Math.round(1000 * seconds)} ms` : `, ${seconds.toFixed(1)} s`));
  $("legend").replaceChildren(
    ...classes.names.slice(0, classes.own).map((name, i) => el("li", {}, el("i", { className: `c${i}` }), name)),
    ...(classes.own < classes.names.length
      ? [el("li", {}, el("i", { className: "other" }), `${classes.names.length - classes.own} other classes`)] : []));
  document.body.classList.remove("empty");
  idle();
  const skipped = rowsRead - rows;
  $("notice").textContent = [
    skipped && `${count(skipped, "row")} with missing values left out.`,
    classes.names.length > 50 && `The class has ${classes.names.length.toLocaleString("en")} different values. Is it the right column?`,
  ].filter(Boolean).join(" ");
  view.show(nodes, classes);
  $("expand").hidden = view.closed.size === 0;
  replay.show(model.depth);
  listInputs();
  listAxes();
  showParts($("panel-load"), [
    { id: "input", title: "Read the data", text: "Table input holds the data as they are.", sql: loadSql },
    { id: "data", title: "Keep what the tree needs", text: "Numbered rows with complete, numeric features and the class.", sql: model.prepare },
  ], choosePart);
  showParts($("panel-train"), sql.trainingParts(model.training), choosePart);
  // the chosen part stays, with its result for the new tree
  part = part && { ...part, statement: undefined };
  if (part) markPart($(`panel-${part.tab}`), part.id);
  showDetails();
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
function report(text) {
  $("error").textContent = text;
}

// ---------------------------------------------------------------- replay of the recursion

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const replay = {
  level: 0,
  run: 0, // number of the running replay, 0 if none

  show(level) {
    this.level = level;
    view.showLevels(level);
    const rows = [...model.nodes.values()].reduce((sum, node) => sum + (depthOf(node.path) === level ? node.n : 0), 0);
    $("iteration").replaceChildren(level ? `Iteration ${level} of ${model.depth}` : "Start", el("span", {}, `, ${count(rows, "row")}`));
    $("back").disabled = level === 0;
    $("next").disabled = level === model.depth;
    $("replay").disabled = model.depth === 0;
    if (!$("panel-plane").hidden) drawPlane();
  },

  step(by) {
    this.stop();
    this.show(Math.min(Math.max(this.level + by, 0), model.depth));
  },

  async start() {
    const mine = (this.run = Date.now()), calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const mark = async (id, ms) => {
      if (this.run !== mine) return;
      markPart($("panel-train"), id, true);
      await pause(ms);
    };
    $("replay").textContent = "Pause";
    openTab($("tab-train"));
    if (view.closed.size && model.nodes.size <= 1000) {
      view.expandAll();
      $("expand").hidden = true;
    }
    if (this.level === model.depth) this.show(0);
    view.fit(); // room for the whole tree
    if (this.level === 0) await mark("rec", 1100);
    while (this.run === mine && this.level < model.depth) {
      if (calm) await pause(1200);
      else for (const id of sql.ITERATION) await mark(id, 170);
      if (this.run !== mine) return;
      this.show(this.level + 1);
      await pause(650);
    }
    for (const id of ["nodes", "splits", "tree"]) await mark(id, calm ? 0 : 450);
    if (this.run === mine) this.stop();
  },

  stop() {
    if (!this.run) return;
    this.run = 0;
    $("replay").textContent = "Replay";
    markPart($("panel-train"), part?.tab === "train" ? part.id : null);
  },
};

// ---------------------------------------------------------------- classification

function listInputs() {
  const used = new Set([...model.nodes.values()].map((node) => node.attr));
  const boxes = [];
  model.features.forEach((name, i) => {
    if (!used.has(name)) return;
    const [min, max] = model.ranges[i];
    const step = 10 ** Math.floor(Math.log10((max - min) / 100));
    const slider = el("input", { type: "range", id: `slider-${i}`, min, max, step, tabIndex: -1, ariaHidden: "true" });
    const number = el("input", { type: "number", id: `value-${i}`, step: "any" });
    slider.addEventListener("input", () => change({ [i]: Number(format(slider.valueAsNumber)) }));
    number.addEventListener("input", () => Number.isFinite(number.valueAsNumber) && change({ [i]: number.valueAsNumber }, i));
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

function change(values, typing) {
  Object.assign(model.values, values);
  setInputs(typing);
  classify();
}

let classifying = false, again = false;
async function classify({ actual, reveal = true } = {}) {
  if (classifying) return void (again = true); // while a slider moves, only the last position counts
  classifying = true;
  const current = model;
  try {
    const statement = sql.classifyQuery(inferenceSql, current.features, current.values);
    const [{ path, prediction }] = await engine.query(statement);
    if (current !== model || document.body.classList.contains("busy")) return;
    const leaf = current.nodes.get(path), share = leaf.counts.get(prediction) / leaf.n;
    current.classify = statement;
    showParts($("panel-classify"), sql.inferenceParts(statement), choosePart);
    if (part?.tab === "classify") {
      markPart($("panel-classify"), part.id);
      if (!$("panel-part").hidden) showDetails();
    }
    if (reveal && replay.level < current.depth) {
      replay.stop();
      replay.show(current.depth);
    }
    view.follow(path);
    if (reveal) view.reveal(path);
    $("expand").hidden = view.closed.size === 0;
    $("prediction").replaceChildren(
      el("strong", {}, el("i", { className: current.classes.key(prediction) }), prediction),
      `Leaf with ${count(leaf.n, "training row")}, ${percent(share)} of this class.`,
      actual === undefined ? "" : ` Actual class: ${actual}.`);
    if (!$("panel-plane").hidden) drawPlane();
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
  const [row] = await engine.query("SELECT * FROM Data USING SAMPLE 1 ROWS");
  if (current !== model) return;
  const values = Object.values(row); // ID, features, Class
  model.values = values.slice(1, -1);
  setInputs();
  classify({ actual: values.at(-1) });
}

// ---------------------------------------------------------------- details of the selected node

function entropy(counts) {
  const n = [...counts.values()].reduce((a, b) => a + b, 0);
  return -[...counts.values()].reduce((sum, c) => sum + (c / n) * Math.log2(c / n), 0) || 0;
}

function conditions(path) {
  const result = [];
  for (let p = path; p > 1n; p >>= 1n) {
    const { attr, thr } = model.nodes.get(p >> 1n);
    result.unshift(`${attr} ${p & 1n ? "≥" : "<"} ${format(thr)}`);
  }
  return result;
}

/** Runs a query once per tree. */
function cached(text) {
  const { cache } = model;
  if (!cache.has(text)) cache.set(text, engine.query(text));
  return cache.get(text);
}

let shown = 0;
/** Fills the open tab for the selected node; hidden tabs are filled when they are opened. */
async function showDetails() {
  const mine = ++shown, current = model, path = view.selected, node = model.nodes.get(path);
  $("where").textContent = path === 1n ? `Root, ${count(node.n, "row")}` : `Node ${path}, ${count(node.n, "row")}`;
  const parent = path > 1n ? model.nodes.get(path >> 1n) : null;
  const outdated = () => mine !== shown || current !== model;
  try {
    if (!$("panel-search").hidden) {
      const panel = $("panel-search");
      if (!node.attr) {
        const pure = node.counts.size === 1;
        return panel.replaceChildren(el("p", { className: "hint" }, `This node is a leaf: ${pure ? "all its rows have the same class"
          : depthOf(path) >= Number($("depth").value) ? "the maximum depth is reached" : "its rows differ in the class but not in the features"}. Select a node with a condition to see how its split was found.`));
      }
      const [candidates, values] = await Promise.all([
        cached(sql.entropyQuery(current.training, path, parent)), cached(sql.valuesQuery(current.training, path, parent, VALUES_SHOWN))]);
      if (outdated()) return;
      const charts = splitCharts({ ...node, entropy: entropy(node.counts) }, candidates, values, current.classes);
      panel.replaceChildren(...charts);
      charts[1].draw();
    } else if (!$("panel-plane").hidden) await drawPlane();
    else if (!$("panel-node").hidden) {
      const rows = await cached(sql.rowsQuery(path, ROWS_SHOWN));
      if (!outdated()) showNode(path, node, rows);
    } else await showPart(path, parent, outdated);
  } catch (error) {
    if (!outdated()) report(error.message);
  }
}

function showNode(path, node, rows) {
  const { nodes, classes } = model, h = entropy(node.counts), way = conditions(path);
  const facts = [["Path", `${path.toString(2)} in binary = ${path}`], ["Entropy", `${h.toFixed(3)} bits`]];
  if (node.attr) {
    const gain = [2n * path, 2n * path + 1n].map((p) => nodes.get(p))
      .reduce((rest, child) => rest - (child.n / node.n) * entropy(child.counts), h);
    facts.push(["Split", `${node.attr} < ${node.thr}`], ["Information gain", `${gain.toFixed(3)} bits`]);
  }
  const shares = [...node.counts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, n]) => el("li", {},
    el("span", {}, name), el("span", { className: "track" }, el("i", { className: classes.key(name), style: `width:${(100 * n) / node.n}%` })),
    el("span", { className: "number" }, n.toLocaleString("en"))));
  if (node.counts.size > 12) shares.push(el("li", { className: "rest" }, `and ${node.counts.size - 12} more classes`));
  $("panel-node").replaceChildren(
    el("div", {},
      el("h2", {}, node.attr ? (path === 1n ? "Root" : "Inner node") : `Leaf: ${node.class}`),
      el("p", { className: "rule" }, way.length ? way.join(" and ") : "All rows"),
      el("dl", {}, ...facts.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])),
      el("ul", { className: "shares" }, ...shares)),
    el("div", {},
      el("h2", {}, node.n > ROWS_SHOWN ? `First ${ROWS_SHOWN} of ${count(node.n, "row")}` : `${count(node.n, "row")} in this node`),
      table(["Row", ...model.features, model.label], rows.map(Object.values))));
}

// ---------------------------------------------------------------- results of the parts of a statement

function choosePart(chosen) {
  const tab = document.querySelector("#statements [role=tab][aria-selected=true]").id.slice(4);
  replay.stop();
  part = { id: chosen.id, title: chosen.title, tab };
  markPart($(`panel-${tab}`), chosen.id);
  openTab($("tab-part"));
}

async function showPart(path, parent, outdated) {
  const panel = $("panel-part");
  if (!part) return panel.replaceChildren(el("p", { className: "hint" }, "Click a part of the SQL statement to see its result."));
  const { id, tab, title } = part, whole = ["nodes", "splits", "tree"].includes(id);
  const statement = tab === "load" ? `SELECT *, COUNT(*) OVER () AS _total FROM ${id === "data" ? "Data" : "input"} LIMIT ${ROWS_SHOWN}`
    : tab === "classify" ? sql.walkQuery(model.classify, id)
      : sql.partQuery(model.training, id, path, parent, ROWS_SHOWN);
  const rows = await cached(statement);
  if (outdated()) return;
  const total = Number(rows[0]?._total ?? rows.length);
  const scope = tab !== "train" ? "" : whole ? " for the whole tree" : path === 1n ? " for the root" : ` for node ${path}`;
  const heading = el("h2", {}, `${title}: ${count(total, "row")}${scope}${total > rows.length ? `, first ${rows.length}` : ""}`);
  if (!rows.length) {
    return panel.replaceChildren(heading, el("p", { className: "hint" }, "The node is a leaf, so no tuples get to this part."));
  }
  const names = Object.keys(rows[0]).filter((name) => name !== "_total");
  // paths are easier to read in binary: one digit per level
  const isPath = names.indexOf("path");
  const head = names.flatMap((name) => (name === "path" ? ["path", "in binary"] : [name]));
  const body = rows.map((row) => names.map((name) => row[name]).flatMap((v, i) => (i === isPath ? [v, v.toString(2)] : [v])));
  panel.replaceChildren(heading, table(head, body));
}

// ---------------------------------------------------------------- the plane of two features

function listAxes() {
  // the most useful features first: rows times entropy removed
  const gain = new Map(model.features.map((f) => [f, 0]));
  for (const [path, node] of model.nodes) {
    if (!node.attr) continue;
    const children = [2n * path, 2n * path + 1n].map((p) => model.nodes.get(p));
    gain.set(node.attr, gain.get(node.attr) + node.n * entropy(node.counts) - children.reduce((sum, c) => sum + c.n * entropy(c.counts), 0));
  }
  const order = [...gain].sort((a, b) => b[1] - a[1]).map(([f]) => f);
  const pair = order.length === 2 ? model.features : order; // x and y stay x and y
  for (const [select, chosen] of [[$("plane-x"), pair[0]], [$("plane-y"), pair[1] ?? pair[0]]]) {
    select.replaceChildren(...model.features.map((f) => el("option", { value: f }, f)));
    select.value = chosen;
  }
}

async function drawPlane() {
  const current = model, x = $("plane-x").value, y = $("plane-y").value;
  const points = await cached(sql.pointsQuery(x, y, POINTS_SHOWN));
  if (current !== model || $("panel-plane").hidden || x !== $("plane-x").value || y !== $("plane-y").value) return;
  const at = (name) => model.features.indexOf(name);
  const others = planeChart($("plane"), {
    x, y, points, nodes: model.nodes, limit: replay.level, selected: view.selected, tuple: [model.values[at(x)], model.values[at(y)]],
  }, model.classes, (a, b) => change(x === y ? { [at(x)]: a } : { [at(x)]: a, [at(y)]: b }));
  $("plane-hint").textContent = `Click to place the tuple to classify.${others ? " Splits on other features are not drawn." : ""}`
    + (model.rows > POINTS_SHOWN ? ` ${POINTS_SHOWN.toLocaleString("en")} of ${count(model.rows, "row")} shown.` : "");
}

// ---------------------------------------------------------------- events

function choose(id) {
  const example = examples.find((e) => e.id === id) ?? examples[0];
  $("example").value = example.id;
  $("about").textContent = example.about;
  $("source").textContent = example.source ? `Source: ${example.source}` : "";
  $("depth").value = $("depth-value").textContent = example.depth;
  return load(example);
}
function openFile(file) {
  const option = $("example").querySelector("[value=file]");
  option.textContent = file.name;
  option.hidden = false;
  $("example").value = "file";
  $("about").textContent = $("source").textContent = "";
  const name = file.name.replace(/[^\w.-]/g, "_"); // no wildcards
  load({ label: file.name, file: name, content: file, sql: `CREATE OR REPLACE TABLE input AS\nFROM ${sql.readCsv(name)}` });
}

for (const group of new Set(examples.map((e) => e.group))) {
  $("example").append(el("optgroup", { label: group }, ...examples.filter((e) => e.group === group).map((e) => el("option", { value: e.id }, e.label))));
}
$("example").append(el("option", { value: "file", hidden: true }));

$("settings").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!document.body.classList.contains("busy")) return train();
  request++;
  engine.cancel();
  fail(new Cancelled());
});
$("example").addEventListener("change", (e) => {
  if (!engine || e.target.value === "file") return;
  choose(e.target.value);
  location.hash = e.target.value; // a link can open an example
});
addEventListener("hashchange", () => {
  const id = location.hash.slice(1);
  if (engine && id !== $("example").value) choose(id);
});
$("file").addEventListener("change", (e) => {
  if (engine && e.target.files[0]) openFile(e.target.files[0]);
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
$("features").addEventListener("change", () => {
  countFeatures();
  train();
});
$("depth").addEventListener("input", (e) => ($("depth-value").textContent = e.target.value));
$("depth").addEventListener("change", train);
$("classify").addEventListener("submit", (e) => e.preventDefault());
$("random").addEventListener("click", () => model && takeRandomRow());
$("replay").addEventListener("click", () => (replay.run ? replay.stop() : replay.start()));
$("back").addEventListener("click", () => replay.step(-1));
$("next").addEventListener("click", () => replay.step(1));
$("expand").addEventListener("click", () => {
  view.expandAll();
  $("expand").hidden = true;
});
$("zoom-in").addEventListener("click", () => view.scaleBy(1.3));
$("zoom-out").addEventListener("click", () => view.scaleBy(1 / 1.3));
$("fit").addEventListener("click", () => view.fit());
$("plane-x").addEventListener("change", drawPlane);
$("plane-y").addEventListener("change", drawPlane);
new ResizeObserver(() => {
  if (!model || document.body.classList.contains("empty")) return;
  document.querySelector(".searches")?.draw();
  if (!$("panel-plane").hidden) drawPlane();
}).observe($("details"));

const HINTS = {
  "tab-load": "Before the training. Click a part to see its rows.",
  "tab-train": "Click a part to see its result for the selected node.",
  "tab-classify": "Follows the values in the form. Click a part to see its result.",
};
function openTab(tab) {
  for (const t of tab.parentElement.children) {
    t.setAttribute("aria-selected", t === tab);
    t.tabIndex = t === tab ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = t !== tab;
  }
  if (HINTS[tab.id]) $("statement-hint").textContent = HINTS[tab.id];
  else if (model) showDetails();
}
for (const list of document.querySelectorAll("[role=tablist]")) {
  const tabs = [...list.children];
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
}
$("copy").addEventListener("click", async () => {
  if (!model) return;
  const tab = document.querySelector("#statements [role=tab][aria-selected=true]").id;
  const text = { "tab-load": `${loadSql};\n\n${model.prepare};`, "tab-train": `${model.training};`, "tab-classify": `${model.classify};` }[tab];
  try {
    await navigator.clipboard.writeText(text);
    $("copy").textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($(tab.replace("tab", "panel")));
    $("copy").textContent = "Selected";
  }
  setTimeout(() => ($("copy").textContent = "Copy SQL"), 1500);
});

// ---------------------------------------------------------------- start

try {
  const mb = (bytes) => (bytes / 1e6).toFixed(0);
  engine = await openEngine((loaded, total) => {
    $("engine").textContent = total >= loaded ? `Loading DuckDB, ${mb(loaded)} of ${mb(total)} MB` : `Loading DuckDB, ${mb(loaded)} MB`;
  });
  $("engine").textContent = `DuckDB ${engine.version} runs in this browser tab`;
  await choose(location.hash.slice(1));
} catch (error) {
  $("engine").textContent = "DuckDB could not be started";
  report(error.message);
}
