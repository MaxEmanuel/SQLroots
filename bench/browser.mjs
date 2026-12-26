#!/usr/bin/env node
// Response times of the web interface in Chromium, for the demonstration paper (paper/demo.tex).
//   (cd web && npm run build && npm run preview) &   then   node bench/browser.mjs [directory]
// Writes results/browser.csv; with a directory, also the SQL as visitors copy it (see copied_sql.py).
// Needs Playwright with Chromium.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const [directory] = process.argv.slice(2), RUNS = 7;
if (directory) mkdirSync(directory, { recursive: true });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
const page = await context.newPage();
page.setDefaultTimeout(60000);
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const text = (id) => page.$eval(`#${id}`, (e) => e.textContent);
const ready = () => page.waitForFunction(() => !document.body.classList.contains("busy") && /accuracy/.test(document.getElementById("summary").textContent));

/** Trains several times; returns nodes, training accuracy and the median time in ms, as shown on the page. */
async function train(runs) {
  const times = [];
  let shown;
  for (let i = 0; i < runs; i++) {
    await page.evaluate(() => (document.getElementById("summary").textContent = ""));
    await page.click("#train");
    await ready();
    shown = (await text("summary")).match(/^([\d,]+) nodes, ([\d.]+) % training accuracy, ([\d.]+) (ms|s)$/);
    times.push(shown[3] * (shown[4] === "s" ? 1000 : 1));
    await page.waitForTimeout(80);
  }
  return [shown[1].replace(",", ""), shown[2], median(times)];
}
/** Longest time from the click on a part of the training statement to its rows, for the root. */
async function slowestPart() {
  return page.evaluate(async () => {
    let longest = 0;
    for (const button of document.querySelectorAll("#panel-train [data-part] button")) {
      const start = performance.now(), old = document.querySelector("#panel-part table");
      button.click();
      while ([null, old].includes(document.querySelector("#panel-part table"))) await new Promise((next) => setTimeout(next, 1));
      longest = Math.max(longest, performance.now() - start);
    }
    return Math.round(longest);
  });
}

async function copy(name) {
  for (const tab of directory ? ["load", "train"] : []) {
    await page.click(`#tab-${tab}`);
    await page.click("#copy");
    writeFileSync(`${directory}/${name}-${tab}.sql`, await page.evaluate(() => navigator.clipboard.readText()));
  }
}

const lines = ["data,rows,features,depth,nodes,training_accuracy_percent,train_ms,slowest_part_ms"];
const add = (...values) => (lines.push(values.join(",")), console.log(lines.at(-1)));
await page.goto("http://localhost:4173/");
await ready();
const rows = async () => (await page.$eval('.node[data-path="1"] .rows', (e) => e.textContent)).replace(",", "");
const features = async () => (await text("features-count")).split(" ")[0];
const depth = async () => (await text("iteration")).match(/of (\d+)/)[1];
for (const id of ["iris", "weather", "penguins", "wine", "breast-cancer", "xor", "circle", "diagonal"]) {
  await page.selectOption("#example", id);
  await page.waitForTimeout(400);
  await ready();
  const result = await train(RUNS);
  add(id, await rows(), await features(), await depth(), ...result, await slowestPart());
  await copy(id);
}
// like the synthetic data of bench.py: A iff x0 + x1 > 1, 5 % label noise
let state = 42;
const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
for (const n of [10000, 100000]) {
  const points = Array.from({ length: n }, () => {
    const x = [random(), random()];
    return [...x, (x[0] + x[1] > 1) !== (random() < 0.05) ? "A" : "B"].join(",");
  });
  const csv = ["x0,x1,class", ...points].join("\n");
  await page.setInputFiles("input[type=file]", { name: `synthetic-${n}.csv`, mimeType: "text/csv", buffer: Buffer.from(csv) });
  await page.waitForTimeout(400);
  await ready();
  await page.evaluate(() => {
    const input = document.getElementById("depth");
    input.value = 10;
    for (const type of ["input", "change"]) input.dispatchEvent(new Event(type));
  });
  await page.waitForTimeout(400);
  await ready();
  add(`synthetic-${n}`, await rows(), await features(), await depth(), ...await train(3), await slowestPart());
  if (directory) writeFileSync(`${directory}/synthetic-${n}.csv`, csv);
  await copy(`synthetic-${n}`);
}
writeFileSync(new URL("results/browser.csv", import.meta.url), lines.join("\n") + "\n");
await browser.close();
