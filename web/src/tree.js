// Draws the tree. Nodes are identified by their path as in train.sql: root 1n, children 2p and 2p + 1.
import { hierarchy, tree as tidyTree } from "d3-hierarchy";
import { select } from "d3-selection";
import { zoom, zoomIdentity, zoomTransform } from "d3-zoom";

const WIDTH = 156, HEIGHT = 58, COLUMN = WIDTH + 16, LEVEL = 116;
const INITIALLY_VISIBLE = 31, MARGIN = 28;
const SMALLEST = 0.6, READABLE = 0.85; // scales: a tree that needs less than SMALLEST to fit opens in READABLE
const SVG = "http://www.w3.org/2000/svg";

export const format = (x) => String(Number(x.toPrecision(8)));
export const count = (n, noun) => `${n.toLocaleString("en")} ${noun}${n === 1 ? "" : "s"}`;

function add(parent, name, attributes = {}, text) {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  if (text !== undefined) element.textContent = text;
  parent.append(element);
  return element;
}

const pen = document.createElement("canvas").getContext("2d");
function shorten(text, width, font) {
  pen.font = font;
  if (pen.measureText(text).width <= width) return text;
  while (text && pen.measureText(text + "…").width > width) text = text.slice(0, -1);
  return text + "…";
}

export class TreeView {
  constructor(svg, tip, onSelect) {
    Object.assign(this, { svg, tip, onSelect, nodes: new Map(), closed: new Set(), route: new Set() });
    this.canvas = add(svg, "g");
    this.zoom = zoom()
      .scaleExtent([0.03, 3])
      // plain wheel scrolls the page; pinch and Ctrl/Cmd + wheel zoom
      .filter((e) => (e.type === "wheel" ? e.ctrlKey || e.metaKey : !e.button))
      .on("zoom", (e) => {
        this.canvas.setAttribute("transform", e.transform);
        if (e.sourceEvent) this.moved = true;
        tip.hidden = true;
      });
    select(svg).call(this.zoom).on("dblclick.zoom", null);
    new ResizeObserver(() => this.moved || this.fit(true)).observe(svg);
  }

  /** nodes: Map path -> {pfad, attribut, grenzwert, anzahl, klasse, counts}; classes: colour keys and names */
  show(nodes, classes) {
    Object.assign(this, { nodes, classes, selected: 1n, moved: false });
    this.closed = new Set();
    this.route = new Set();
    // open level by level while the tree stays readable
    if (nodes.size > INITIALLY_VISIBLE) {
      let level = [1n], visible = 1;
      while (level.length) {
        const next = level.filter((p) => nodes.get(p).attribut).flatMap((p) => [2n * p, 2n * p + 1n]);
        if (visible + next.length > INITIALLY_VISIBLE) break;
        visible += next.length;
        level = next;
      }
      this.closed = new Set(level.filter((p) => nodes.get(p).attribut));
    }
    this.draw();
    this.fit(true);
  }

  expandAll() {
    this.closed.clear();
    this.draw();
    this.fit();
  }

  toggle(path) {
    if (!this.closed.delete(path)) this.closed.add(path);
    this.draw();
  }

  choose(path, focus) {
    this.selected = path;
    this.draw();
    if (focus) {
      this.canvas.querySelector(`[data-path="${path}"]`)?.focus({ preventScroll: true });
      this.reveal(path);
    }
    this.onSelect(path);
  }

  /** Marks the way from the root to a leaf and opens it. */
  follow(leaf) {
    this.route = new Set();
    for (let p = leaf; p > 0n; p >>= 1n) {
      this.route.add(p);
      if (p !== leaf) this.closed.delete(p);
    }
    this.draw();
  }

  draw() {
    const { nodes, closed } = this;
    const root = hierarchy(1n, (p) => (nodes.get(p).attribut && !closed.has(p) ? [2n * p, 2n * p + 1n] : null));
    tidyTree().nodeSize([COLUMN, LEVEL]).separation(() => 1)(root);
    this.points = root.descendants();
    const focused = document.activeElement?.closest?.("[data-path]")?.dataset.path;
    this.canvas.replaceChildren();

    const total = nodes.get(1n).anzahl;
    const links = root.links().sort((a, b) => this.route.has(a.target.data) - this.route.has(b.target.data));
    for (const { source: s, target: t } of links) {
      const y1 = s.y + HEIGHT, y2 = t.y, middle = (y1 + y2) / 2;
      add(this.canvas, "path", {
        class: this.route.has(t.data) ? "link route" : "link",
        d: `M${s.x},${y1 - 6}V${y1}C${s.x},${middle} ${t.x},${middle} ${t.x},${y2}`,
        "stroke-width": 1.5 + (12 * nodes.get(t.data).anzahl) / total,
      });
    }
    for (const { target: t } of links) {
      // on the outer side, as the link arrives from the parent's side
      const right = t.data & 1n, gap = 8 + (6 * nodes.get(t.data).anzahl) / total;
      add(this.canvas, "text", { class: right ? "answer" : "answer left", x: t.x + (right ? gap : -gap), y: t.y - 9 }, right ? "no" : "yes");
    }
    for (const point of this.points) this.drawNode(point);
    if (focused) this.canvas.querySelector(`[data-path="${focused}"]`)?.focus({ preventScroll: true });
  }

  drawNode({ data: path, x, y }) {
    const node = this.nodes.get(path), inner = node.attribut !== null;
    const state = `${inner ? "" : " leaf"}${this.route.has(path) ? " route" : ""}${path === this.selected ? " selected" : ""}`;
    const g = add(this.canvas, "g", {
      class: "node" + state, transform: `translate(${x - WIDTH / 2},${y})`, "data-path": path,
      tabindex: path === this.selected ? 0 : -1, role: "button", "aria-pressed": path === this.selected,
      "aria-label": `${inner ? `${node.attribut} less than ${format(node.grenzwert)}?` : `Leaf: ${node.klasse}`}, ${count(node.anzahl, "row")}`,
    });
    add(g, "rect", { class: "card", width: WIDTH, height: HEIGHT, rx: 6 });
    const font = "600 13px system-ui, sans-serif";
    if (inner) {
      const condition = ` < ${format(node.grenzwert)}`;
      pen.font = font;
      const room = WIDTH - 22 - pen.measureText(condition).width;
      add(g, "text", { class: "title", x: 10, y: 20 }, shorten(node.attribut, room, font) + condition);
    } else {
      add(g, "circle", { class: this.classes.key(node.klasse), cx: 15, cy: 15.5, r: 5 });
      add(g, "text", { class: "title", x: 26, y: 20 }, shorten(node.klasse, WIDTH - 36, font));
    }
    // class distribution
    const parts = this.classes.group(node.counts), space = WIDTH - 20 - 2 * (parts.length - 1);
    let left = 10;
    for (const [key, n] of parts) {
      const width = Math.max((space * n) / node.anzahl, 1);
      add(g, "rect", { class: key, x: left, y: 28, width, height: 6, rx: Math.min(2, width / 2) });
      left += width + 2;
    }
    add(g, "text", { class: "rows", x: 10, y: 49 }, count(node.anzahl, "row"));

    if (inner) {
      const open = !this.closed.has(path);
      const button = add(g, "g", { class: "toggle", transform: `translate(${WIDTH - 10},${HEIGHT - 13})` });
      let hidden = "−";
      if (!open) hidden = `+${this.descendants(path).toLocaleString("en")}`;
      const width = Math.max(20, 10 + 7 * hidden.length);
      add(button, "rect", { x: -width, y: -10, width, height: 18, rx: 4 });
      add(button, "text", { x: -width / 2, y: 3.5 }, hidden);
      add(button, "title", {}, open ? "Hide the subtree" : "Show the subtree");
      button.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggle(path);
      });
    }

    g.addEventListener("click", () => this.choose(path));
    g.addEventListener("keydown", (e) => this.key(e, path));
    g.addEventListener("pointerenter", (e) => e.pointerType === "mouse" && this.showTip(node, g));
    g.addEventListener("pointerleave", () => (this.tip.hidden = true));
  }

  descendants(path) {
    if (!this.nodes.get(path).attribut) return 0;
    return 2 + this.descendants(2n * path) + this.descendants(2n * path + 1n);
  }

  // The path encoding makes navigation arithmetic: parent p >> 1, children 2p and 2p + 1.
  key(event, path) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (this.nodes.get(path).attribut) this.toggle(path);
      return;
    }
    const target = { ArrowUp: path >> 1n, ArrowLeft: 2n * path, ArrowDown: 2n * path, ArrowRight: 2n * path + 1n }[event.key];
    if (!target || !this.nodes.has(target)) return;
    event.preventDefault();
    this.closed.delete(path);
    this.choose(target, true);
  }

  showTip(node, g) {
    const { tip } = this;
    tip.replaceChildren();
    const heading = document.createElement("strong");
    heading.textContent = node.attribut ? `${node.attribut} < ${format(node.grenzwert)}` : node.klasse;
    tip.append(heading);
    for (const [klass, n] of [...node.counts].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      const line = document.createElement("span");
      const key = document.createElement("i");
      key.className = this.classes.key(klass);
      line.append(key, `${n.toLocaleString("en")} ${klass}`);
      tip.append(line);
    }
    if (node.counts.size > 8) tip.append(`and ${node.counts.size - 8} more classes`);
    tip.hidden = false;
    const stage = tip.parentElement.getBoundingClientRect(), box = g.getBoundingClientRect();
    const x = box.left + box.width / 2 - stage.left - tip.offsetWidth / 2;
    const below = box.bottom - stage.top + 8;
    const above = box.top - stage.top - tip.offsetHeight - 8;
    tip.style.left = `${Math.max(4, Math.min(x, stage.width - tip.offsetWidth - 4))}px`;
    tip.style.top = `${below + tip.offsetHeight > stage.height && above > 0 ? above : below}px`;
  }

  /** Moves the canvas as little as possible so that the node is visible. */
  reveal(path) {
    const point = this.points.find((p) => p.data === path), { clientWidth: w, clientHeight: h } = this.svg;
    const t = zoomTransform(this.svg);
    const [left, top] = t.apply([point.x - WIDTH / 2, point.y]), [right, bottom] = t.apply([point.x + WIDTH / 2, point.y + HEIGHT]);
    const shift = (low, high, size) => (low < MARGIN ? MARGIN - low : high > size - MARGIN ? size - MARGIN - high : 0);
    const dx = shift(left, right, w), dy = shift(top, bottom, h);
    if (!dx && !dy) return;
    this.moved = true;
    select(this.svg).call(this.zoom.translateBy, dx / t.k, dy / t.k);
  }

  scaleBy(factor) {
    this.moved = true;
    select(this.svg).call(this.zoom.scaleBy, factor);
  }

  /** Shows the whole tree; with readable = true, large trees start at the root in a legible size instead. */
  fit(readable) {
    const { clientWidth: w, clientHeight: h } = this.svg;
    if (!this.points || !w) return;
    const xs = this.points.map((p) => p.x);
    const left = Math.min(...xs) - WIDTH / 2, right = Math.max(...xs) + WIDTH / 2;
    const bottom = Math.max(...this.points.map((p) => p.y)) + HEIGHT;
    let k = Math.min((w - 2 * MARGIN) / (right - left), (h - 2 * MARGIN) / bottom, 1.15);
    let x = w / 2 - (k * (left + right)) / 2;
    if (readable && k < SMALLEST) {
      k = READABLE;
      // keep the root in the middle unless the tree would leave free space on one side
      x = (right - left) * k <= w - 2 * MARGIN ? w / 2 - (k * (left + right)) / 2
        : Math.min(MARGIN - k * left, Math.max(w - MARGIN - k * right, w / 2));
    }
    select(this.svg).call(this.zoom.transform, zoomIdentity.translate(x, MARGIN).scale(k));
    this.moved = !readable;
  }
}
