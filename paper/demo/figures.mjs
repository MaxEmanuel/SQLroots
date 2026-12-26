// Screenshots of the web interface for demo.tex, as vector graphics. Needs Playwright with Chromium and
// the running page: (cd ../../web && npm run build && npm run preview) & node figures.mjs
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const out = new URL("./", import.meta.url).pathname, page = process.argv[2] ?? "http://localhost:4173/";
const browser = await chromium.launch();

async function open(width, height, example, css = "") {
  const p = await browser.newPage({ viewport: { width, height } });
  p.setDefaultTimeout(15000);
  await p.emulateMedia({ media: "screen", colorScheme: "light" });
  await p.goto(`${page}#${example}`);
  // a static font: Chromium embeds variable fonts as Type 3, which ACM does not accept
  await p.addStyleTag({ content: `body, body :not(pre, pre *) { font-family: "Liberation Sans", "DejaVu Sans", sans-serif !important; } ${css}` });
  await ready(p);
  return p;
}
async function ready(p) {
  await p.waitForFunction(() => !document.body.classList.contains("busy") && /accuracy/.test(document.getElementById("summary").textContent));
  await p.waitForTimeout(500); // transitions
}
async function depth(p, value) {
  await p.evaluate((v) => {
    const input = document.getElementById("depth");
    input.value = v;
    for (const type of ["input", "change"]) input.dispatchEvent(new Event(type));
  }, value);
  await p.waitForTimeout(200);
  await ready(p);
}
/** Writes one SVG element with its computed styles to a PDF of the same size, plus some pixels below. */
async function save(p, selector, name, below = 0) {
  const { html, width, height } = await p.evaluate((sel) => {
    const element = document.querySelector(sel), copy = element.cloneNode(true), box = element.getBoundingClientRect();
    const all = (e) => [e, ...e.querySelectorAll("*")], copies = all(copy);
    all(element).forEach((e, i) => {
      const style = getComputedStyle(e);
      for (const key of ["fill", "stroke", "stroke-width", "stroke-dasharray", "opacity", "fill-opacity", "stroke-opacity",
        "font-size", "font-family", "text-anchor", "display"]) copies[i].style.setProperty(key, style.getPropertyValue(key));
    });
    copy.setAttribute("width", box.width);
    copy.setAttribute("height", box.height);
    copy.style.display = "block";
    return { html: copy.outerHTML, width: Math.ceil(box.width), height: Math.ceil(box.height) };
  }, selector);
  const sheet = await browser.newPage();
  await sheet.setContent(`<style>body { margin: 0; } svg { overflow: visible; }</style>${html}`);
  await sheet.pdf({ path: `${out}${name}.pdf`, width: `${width}px`, height: `${height + below}px`, printBackground: true, pageRanges: "1" });
  await sheet.close();
}

await Promise.all([
  (async () => {
    const width = 1340, height = 764, p = await open(width, height, "iris");
    await depth(p, 3);
    await p.click('.node[data-path="3"]');
    await p.click("#panel-train [data-part=candidates] button");
    await p.waitForSelector("#panel-part table");
    await p.click("#tab-search");
    await p.click("#fit");
    await p.$eval("#panel-train [data-part=candidates]", (e) => { e.parentElement.scrollTop += e.getBoundingClientRect().top - e.parentElement.getBoundingClientRect().top - 34; });
    await p.waitForTimeout(500);
    await p.pdf({ path: `${out}interface.pdf`, width: `${width}px`, height: `${height}px`, printBackground: true, pageRanges: "1" });
  })(),
  ...[6, 20].map(async (limit) => {
    const p = await open(460, 900, "diagonal", "#plane text { font-size: 19px !important; } #plane .tuple { display: none; }");
    await depth(p, limit);
    await p.click("#tab-plane");
    await p.waitForTimeout(400);
    await save(p, "#plane svg, svg#plane", `diagonal-${limit}`, 16);
  }),
  ...["iris", "xor"].map(async (example) => {
    const p = await open(300, 900, example, "figure text { font-size: 13px !important; }");
    await save(p, "#panel-search figure.chosen svg", `entropy-${example}`);
  }),
]);
await browser.close();
