// Shows a statement as a sequence of its parts, each with an explanation.
import { el } from "./dom.js";

const KEYWORDS = new Set(`ALL AND AS ASC BETWEEN BIGINT BOOLEAN BY CASE CAST COUNT CREATE DESC DOUBLE ELSE END EXCLUDE FLOOR FROM
  GREATEST GROUP IN INSERT INTEGER INTO IS JOIN LEAD LEFT LIMIT LN MATERIALIZED MIN MODE NOT NULL OFFSET ON OR ORDER OVER
  PARTITION PRECISION RECURSIVE REPLACE ROW_NUMBER SELECT SUM TABLE TEXT THEN UNION VALUES WHEN WHERE WITH WITHIN`.split(/\s+/));

/** One element per line, so that long lines wrap below their own indentation. */
function code(sql) {
  // The explanations replace the comments, except for the depth, which can be changed.
  const lines = sql.split("\n").filter((line) => line.trim() && !/^\s*--/.test(line)).map((line) => line.replace(/\s*--(?! max\. depth).*/, ""));
  const indent = Math.min(...lines.map((line) => line.search(/\S/)));
  return el("pre", {}, ...lines.map((line) => {
    const row = el("div", {});
    row.style.setProperty("--indent", `${line.search(/\S/) - indent}ch`);
    // strings and quoted names stay as they are, keywords are bold
    for (const token of line.trim().split(/('(?:[^']|'')*'|"(?:[^"]|"")*"|--.*|\w+)/)) {
      const text = /^\s+/.test(token) ? token.replace(/\s+/g, " ") : token; // no columns
      row.append(token.startsWith("--") ? el("span", {}, token) : KEYWORDS.has(token) ? el("b", {}, token) : text);
    }
    return row;
  }));
}

export function showParts(panel, parts, choose) {
  panel.replaceChildren(...parts.map((part, i) => {
    const button = el("button", { type: "button", ariaPressed: "false" }, el("strong", {}, `${i + 1}. ${part.title}`), el("span", {}, part.text));
    const section = el("section", { className: "part" }, button, code(part.sql));
    section.dataset.part = part.id;
    section.addEventListener("click", () => getSelection().isCollapsed && choose(part));
    return section;
  }));
}

/** Marks one part and scrolls its panel, but not the page, to it. */
export function markPart(panel, id, scroll) {
  for (const section of panel.children) {
    const marked = section.dataset.part === id;
    section.classList.toggle("marked", marked);
    section.querySelector("button")?.setAttribute("aria-pressed", marked);
    if (marked && scroll && panel.scrollHeight > panel.clientHeight) {
      const top = section.offsetTop - panel.offsetTop;
      if (top < panel.scrollTop || top + section.offsetHeight > panel.scrollTop + panel.clientHeight) panel.scrollTop = top - 8;
    }
  }
}
