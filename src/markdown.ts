// Markdown → HTML for the preview.
//
// markdown-it with GitHub's habits added: task lists, heading anchors and
// highlighted fences. The one thing it does that a plain renderer does not is
// stamp each block with the source line it came from (`data-line`), which is
// what scroll sync and clicking a checkbox both stand on. A block without it
// is a block the preview cannot line up with the editor.
//
// Output is NOT safe to insert as-is; `preview.ts` sanitises it. Raw HTML in
// Markdown is allowed on purpose — READMEs are full of `<details>` and
// centred logos — and sanitising is the price.

import markdownit, { type MarkdownIt, type Token } from "markdown-it";
import hljs from "highlight.js/lib/common";
import { slugify, type DocKind } from "./text";

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function highlight(code: string, lang: string): string {
  const name = lang.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (name && hljs.getLanguage(name)) {
    try {
      return hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
    } catch { /* fall through to plain */ }
  }
  return escapeHtml(code);
}

/** Every opening block tag carries its first source line. */
function sourceLines(md: MarkdownIt) {
  md.core.ruler.push("source_lines", (state) => {
    for (const t of state.tokens) {
      if (t.map && t.block && (t.nesting === 1 || t.nesting === 0) && t.type !== "inline") {
        t.attrSet("data-line", String(t.map[0]));
      }
    }
  });
  // The default fence renderer puts attributes on the inner <code>, which is
  // fine for lookup, but the <pre> is the box that has a position worth
  // scrolling to.
  md.renderer.rules.fence = (tokens, idx, options) => {
    const t = tokens[idx];
    const info = t.info ? md.utils.unescapeAll(t.info).trim() : "";
    const lang = info.split(/\s+/)[0] ?? "";
    const body = options.highlight ? options.highlight(t.content, lang, "") : escapeHtml(t.content);
    const cls = lang ? ` class="hljs language-${escapeHtml(lang)}"` : ` class="hljs"`;
    const line = t.attrGet("data-line");
    return `<pre${line !== null ? ` data-line="${line}"` : ""}><code${cls}>${body}</code></pre>\n`;
  };
}

/** A heading's words, without the Markdown around them. */
function headingText(inline: Token | undefined): string {
  return inline?.children?.filter((c) => c.type === "text" || c.type === "code_inline").map((c) => c.content).join("") ?? "";
}

/** GitHub-style ids on headings, de-duplicated with -1, -2, … */
function headingIds(md: MarkdownIt) {
  md.core.ruler.push("heading_ids", (state) => {
    const seen = new Map<string, number>();
    const toks = state.tokens;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].type !== "heading_open") continue;
      const text = headingText(toks[i + 1]);
      const base = slugify(text) || "section";
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      toks[i].attrSet("id", n === 0 ? base : `${base}-${n}`);
    }
  });
}

/**
 * `- [ ]` and `- [x]` as checkboxes. The box carries its list item's source
 * line so a click can flip the character in the editor; it is not `disabled`,
 * because a disabled input swallows the click that would say so.
 */
function taskLists(md: MarkdownIt) {
  md.core.ruler.after("inline", "task_lists", (state) => {
    const toks = state.tokens;
    for (let i = 2; i < toks.length; i++) {
      const inline = toks[i];
      if (inline.type !== "inline" || toks[i - 1].type !== "paragraph_open" || toks[i - 2].type !== "list_item_open") continue;
      const first = inline.children?.[0];
      if (!first || first.type !== "text") continue;
      const m = /^\[([ xX])\](?=\s|$)/.exec(first.content);
      if (!m) continue;
      first.content = first.content.slice(3).replace(/^\s/, "");
      const item: Token = toks[i - 2];
      const line = item.map ? item.map[0] : -1;
      const box = new state.Token("html_inline", "", 0);
      box.content = `<input type="checkbox" class="task-box"${m[1] !== " " ? " checked" : ""} data-task-line="${line}">`;
      inline.children!.unshift(box);
      item.attrJoin("class", "task-item");
      // Mark the list itself, so its bullets can be hidden.
      for (let j = i - 3; j >= 0; j--) {
        const t = toks[j];
        if ((t.type === "bullet_list_open" || t.type === "ordered_list_open") && t.level === item.level - 1) {
          if (!String(t.attrGet("class") ?? "").includes("task-list")) t.attrJoin("class", "task-list");
          break;
        }
      }
    }
  });
}

/** Front matter shown as what it is, rather than as a rule and a heading. */
function frontMatter(src: string): { meta: string | null; body: string; offset: number } {
  const m = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/.exec(src);
  if (!m) return { meta: null, body: src, offset: 0 };
  return { meta: m[1], body: src.slice(m[0].length), offset: m[0].split("\n").length - 1 };
}

export function createRenderer(): MarkdownIt {
  // Raw HTML is passed through on purpose: Markdown allows it, and documents
  // use it (<details>, <kbd>, tables with spans). It is never trusted: every
  // caller of render() puts the result through DOMPurify before it reaches the
  // page (preview.ts, reader.ts), and the CSP in tauri.conf.json allows no
  // inline script. A new caller must do the same.
  const md = markdownit({ html: true, linkify: true, typographer: false, highlight });
  md.use(sourceLines).use(headingIds).use(taskLists);
  return md;
}

let shared: MarkdownIt | null = null;

export function render(src: string): string {
  shared ??= createRenderer();
  const { meta, body, offset } = frontMatter(src);
  const env = {};
  const tokens = shared.parse(body, env);
  if (offset) {
    // The body was parsed without the front matter, so its lines are short
    // by the header's length; put them back where the editor has them.
    for (const t of tokens) {
      if (t.map) t.map = [t.map[0] + offset, t.map[1] + offset];
      const line = t.attrGet("data-line");
      if (line !== null) t.attrSet("data-line", String(Number(line) + offset));
      if (t.children) for (const c of t.children) {
        if (c.type === "html_inline") c.content = c.content.replace(/data-task-line="(\d+)"/, (_: string, n: string) => `data-task-line="${Number(n) + offset}"`);
      }
    }
  }
  const html = shared.renderer.render(tokens, shared.options, env);
  if (meta === null) return html;
  return `<pre class="front-matter" data-line="0"><code>${escapeHtml(meta)}</code></pre>\n${html}`;
}

/**
 * Plain text → HTML, for a `.txt` document. Paragraphs are split on blank
 * lines and each carries its first source line, as Markdown blocks do, so
 * scroll sync, find, read-aloud and Ask Claude line up without knowing the
 * difference. Everything is escaped: in a text file `<b>` is four characters.
 * Single line breaks stay as `\n` text — shown by `white-space: pre-wrap` on
 * `p.plain`, and read as a space by read-aloud and find, as Markdown's soft
 * breaks are — and runs of spaces keep their width.
 */
export function renderPlain(src: string, byLine = false): string {
  const lines = src.split("\n");
  const out: string[] = [];
  let start = -1;
  const flush = (end: number) => {
    if (start < 0) return;
    // Each line carries its own number too: a log has no blank lines, and one
    // block for the whole file would put every line at line 0 for scroll
    // sync, read-aloud and Ask Claude's suggestion boxes.
    const body = lines.slice(start, end)
      .map((l, i) => `<span class="ln" data-line="${start + i}">${escapeHtml(l.replace(/\r$/, ""))}</span>`)
      .join("\n");
    out.push(`<p class="plain${byLine ? " by-line" : ""}" data-line="${start}">${body}</p>`);
    start = -1;
  };
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") flush(i);
    else if (start < 0) start = i;
  }
  flush(lines.length);
  return out.join("\n") + (out.length ? "\n" : "");
}

/** The preview's HTML for a document of either kind. Not safe as-is: see `render`. */
export function renderDoc(src: string, kind: DocKind, byLine = false): string {
  return kind === "text" ? renderPlain(src, byLine) : render(src);
}

export interface Heading {
  /** 0-based source line, as the editor has it. */
  line: number;
  level: number;
  text: string;
}

/**
 * The document's headings, found by the same parser the preview uses, so a
 * `#` inside a code fence is not one and a setext heading is. Works without
 * the preview, which the editor-only view never renders.
 */
export function headings(src: string, kind: DocKind = "markdown"): Heading[] {
  // A text file has no headings: a line of `#` there is just a line.
  if (kind === "text") return [];
  shared ??= createRenderer();
  const { body, offset } = frontMatter(src);
  const toks = shared.parse(body, {});
  const out: Heading[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type !== "heading_open" || !t.map) continue;
    out.push({ line: t.map[0] + offset, level: Number(t.tag.slice(1)), text: headingText(toks[i + 1]).trim() });
  }
  return out;
}
