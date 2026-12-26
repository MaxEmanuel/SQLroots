// The two charts below the tree: the split search of a node and the plane of two features.
import { scaleLinear } from "d3-scale";
import { count, el, format, svg } from "./dom.js";

const SEARCHES_SHOWN = 12;

/**
 * Weighted entropy of every threshold, one small chart per feature, best feature first.
 * node: {attr, thr, entropy}; candidates: [{attr, thr, entropy}]; values: [{attr, val, class}]
 */
export function splitCharts(node, candidates, values, classes) {
  const features = new Map();
  for (const c of candidates) {
    if (!features.has(c.attr)) features.set(c.attr, []);
    features.get(c.attr).push(c);
  }
  const best = (list) => list.reduce((a, b) => (b.entropy < a.entropy ? b : a));
  const order = [...features].map(([attr, list]) => ({ attr, list, best: attr === node.attr ? { thr: node.thr, entropy: best(list).entropy } : best(list) }))
    .sort((a, b) => (b.attr === node.attr) - (a.attr === node.attr) || a.best.entropy - b.best.entropy);
  const lanes = [...new Set(classes.names.map(classes.key))];
  const cells = order.slice(0, SEARCHES_SHOWN).map((feature) => {
    const text = (c) => `< ${format(c.thr)}: entropy ${c.entropy.toFixed(3)}`;
    const readout = el("span", {}, text(feature.best));
    const chart = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const chosen = feature.attr === node.attr;
    chart.setAttribute("role", "img");
    chart.setAttribute("aria-label", `${feature.attr}: best threshold ${text(feature.best)}`);
    const cell = el("figure", { className: chosen ? "chosen" : "" },
      el("figcaption", {}, el("strong", {}, feature.attr), chosen ? " chosen" : "", el("br"), readout), chart);
    const rows = values.filter((v) => v.attr === feature.attr);
    cell.draw = () => {
      const width = chart.clientWidth, height = 70, lane = 7;
      chart.replaceChildren();
      chart.setAttribute("height", height + 10 + lanes.length * lane + 18);
      const all = [...rows.map((r) => r.val), ...feature.list.map((c) => c.thr)];
      const low = Math.min(...all), high = Math.max(...all);
      const x = scaleLinear([low, high], [6, width - 6]), y = scaleLinear([0, node.entropy], [height, 6]);
      const bottom = height + 10 + lanes.length * lane;
      svg(chart, "line", { class: "base", x1: 0, x2: width, y1: height + 0.5, y2: height + 0.5 });
      svg(chart, "line", { class: "before", x1: 0, x2: width, y1: y(node.entropy), y2: y(node.entropy) });
      svg(chart, "line", { class: "threshold", x1: x(feature.best.thr), x2: x(feature.best.thr), y1: y(feature.best.entropy), y2: bottom });
      svg(chart, "path", { class: "curve", d: `M${feature.list.map((c) => `${x(c.thr)},${y(c.entropy)}`).join("L")}` });
      for (const row of rows) {
        const key = classes.key(row.class);
        svg(chart, "circle", { class: key, cx: x(row.val), cy: height + 12 + lanes.indexOf(key) * lane, r: 2.5 });
      }
      svg(chart, "circle", { class: "best", cx: x(feature.best.thr), cy: y(feature.best.entropy), r: 4.5 });
      svg(chart, "text", { x: 0, y: bottom + 14 }, format(low));
      svg(chart, "text", { x: width, y: bottom + 14, "text-anchor": "end" }, format(high));
      const cursor = svg(chart, "circle", { class: "cursor", r: 4, visibility: "hidden" });
      chart.onpointermove = (e) => {
        const at = x.invert(e.clientX - chart.getBoundingClientRect().left);
        const near = feature.list.reduce((a, b) => (Math.abs(b.thr - at) < Math.abs(a.thr - at) ? b : a));
        for (const [k, v] of Object.entries({ cx: x(near.thr), cy: y(near.entropy), visibility: "visible" })) cursor.setAttribute(k, v);
        readout.textContent = text(near);
      };
      chart.onpointerleave = () => {
        cursor.setAttribute("visibility", "hidden");
        readout.textContent = text(feature.best);
      };
    };
    return cell;
  });
  const grid = el("div", { className: "searches" }, ...cells);
  grid.draw = () => cells.forEach((cell) => cell.draw());
  const rest = order.length - cells.length;
  return [
    el("p", { className: "hint" }, `Entropy after a split at every possible threshold, before the split it is ${node.entropy.toFixed(3)} (dashed). `
      + `The dots below are the rows, by class.${rest > 0 ? ` ${count(rest, "feature")} with higher entropy not shown.` : ""}`),
    grid,
  ];
}

/**
 * Scatter plot of two features with the regions of the nodes.
 * plot: {x, y: features, points: [{x, y, class, path}], nodes, limit, selected, tuple: [x, y] or null}
 */
export function planeChart(chart, plot, classes, pick) {
  const { nodes, limit, selected } = plot;
  const height = chart.clientHeight, left = 48, bottom = height - 24;
  let width = chart.clientWidth;
  chart.replaceChildren();
  const range = (key) => {
    const all = plot.points.map((p) => p[key]), low = Math.min(...all), high = Math.max(...all), pad = (high - low || 1) * 0.04;
    return [low - pad, high + pad];
  };
  const [x0, x1] = range("x"), [y0, y1] = range("y"), ratio = (x1 - x0) / (y1 - y0);
  if (ratio > 0.8 && ratio < 1.25) width = Math.min(width, left + 10 + 2 * (bottom - 8) * ratio); // similar scales: circles stay roundish
  const x = scaleLinear([x0, x1], [left, width - 10]), y = scaleLinear([y0, y1], [bottom, 8]);

  // Walk down the tree; a split on a third feature cannot be drawn here, its node stays one region.
  const regions = [], splits = [];
  let outline = null, others = false;
  (function visit(path, depth, [x0, x1], [y0, y1]) {
    const node = nodes.get(path);
    const box = { x: x(x0), y: y(y1), width: x(x1) - x(x0), height: y(y0) - y(y1) };
    if (path === selected) outline = box;
    const open = node.attr && depth < limit;
    if (open && node.attr !== plot.x && node.attr !== plot.y) others = true;
    if (!open || (node.attr !== plot.x && node.attr !== plot.y)) return regions.push([box, node]);
    const cut = (low, high) => Math.min(Math.max(node.thr, low), high);
    if (node.attr === plot.x) {
      const at = cut(x0, x1);
      splits.push([x(at), y(y0), x(at), y(y1)]);
      visit(2n * path, depth + 1, [x0, at], [y0, y1]);
      visit(2n * path + 1n, depth + 1, [at, x1], [y0, y1]);
    } else {
      const at = cut(y0, y1);
      splits.push([x(x0), y(at), x(x1), y(at)]);
      visit(2n * path, depth + 1, [x0, x1], [y0, at]);
      visit(2n * path + 1n, depth + 1, [x0, x1], [at, y1]);
    }
  })(1n, 0, x.domain(), y.domain());

  for (const [box, node] of regions) svg(chart, "rect", { class: `region ${classes.key(node.class)}`, ...box });
  for (const [x1, y1, x2, y2] of splits) svg(chart, "line", { class: "split", x1, y1, x2, y2 });
  const under = (path) => {
    const extra = path.toString(2).length - selected.toString(2).length;
    return extra >= 0 && path >> BigInt(extra) === selected;
  };
  for (const p of plot.points) {
    svg(chart, "circle", { class: `point ${classes.key(p.class)}${under(p.path) ? "" : " faded"}`, cx: x(p.x), cy: y(p.y), r: 3.5 });
  }
  if (outline && selected !== 1n) svg(chart, "rect", { class: "outline", ...outline });
  if (plot.tuple) {
    const inside = (v, [low, high]) => Math.min(Math.max(v, low), high);
    const at = `translate(${x(inside(plot.tuple[0], x.domain()))},${y(inside(plot.tuple[1], y.domain()))})`;
    const mark = svg(chart, "g", { class: "tuple", transform: at });
    svg(mark, "circle", { r: 8 });
    svg(mark, "path", { d: "M-13,0H13M0,-13V13" });
  }
  for (const tick of x.ticks(Math.max(2, width / 90))) svg(chart, "text", { x: x(tick), y: bottom + 16, "text-anchor": "middle" }, format(tick));
  for (const tick of y.ticks(Math.max(2, height / 50))) svg(chart, "text", { x: left - 6, y: y(tick) + 4, "text-anchor": "end" }, format(tick));
  chart.onclick = (e) => {
    const box = chart.getBoundingClientRect(), at = [e.clientX - box.left, e.clientY - box.top];
    if (at[0] < left || at[0] > width - 10 || at[1] < 8 || at[1] > bottom) return;
    const round = (scale, pixel) => Number(scale.invert(pixel).toPrecision(4));
    pick(round(x, at[0]), round(y, at[1]));
  };
  return others;
}
