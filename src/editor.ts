// The CodeMirror editor, set up for prose rather than code.
//
// Browser spellcheck is off because Harper is the spellchecker: two sets of
// squiggles that disagree about the same word is worse than either. Settings
// live in a compartment so a font change is a reconfigure, not a new state —
// a new state would throw the undo history away with it.

import {
  EditorState, Compartment, EditorSelection, type Extension, type TransactionSpec, type Text, type Transaction,
} from "@codemirror/state";
import {
  EditorView, keymap, drawSelection, dropCursor, highlightActiveLine, highlightSpecialChars,
  rectangularSelection, crosshairCursor, lineNumbers, placeholder, type ViewUpdate, type Command,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { syntaxHighlighting, HighlightStyle, bracketMatching, indentOnInput } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { tags as t } from "@lezer/highlight";
import type { Settings } from "./api";
import { mapSelectionThrough } from "./selection";
import type { DocKind } from "./text";

const chrome = EditorView.theme({
  "&": { color: "var(--fg)", backgroundColor: "var(--bg)", height: "100%" },
  ".cm-scroller": { lineHeight: "1.65" },
  ".cm-content": { caretColor: "var(--accent)", padding: "28px 0 40vh" },
  ".cm-line": { padding: "0 32px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: "var(--selection)" },
  ".cm-activeLine": { backgroundColor: "var(--active-line)" },
  ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--faint)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 4px 0 16px", minWidth: "40px" },
  ".cm-selectionMatch": { backgroundColor: "var(--match)" },
  ".cm-searchMatch": { backgroundColor: "var(--match)", outline: "1px solid var(--border-strong)" },
  ".cm-placeholder": { color: "var(--faint)" },
  ".cm-panels": { backgroundColor: "var(--bg-raised)", color: "var(--fg)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-tooltip": { backgroundColor: "var(--bg-raised)", border: "1px solid var(--border)", color: "var(--fg)", borderRadius: "8px" },
});

/** Markdown that looks like what it will become, without hiding the marks. */
const prose = HighlightStyle.define([
  { tag: t.heading1, fontWeight: "700", fontSize: "1.45em", color: "var(--heading)" },
  { tag: t.heading2, fontWeight: "700", fontSize: "1.25em", color: "var(--heading)" },
  { tag: t.heading3, fontWeight: "700", fontSize: "1.1em", color: "var(--heading)" },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: "700", color: "var(--heading)" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "var(--link)" },
  { tag: t.url, color: "var(--faint)" },
  { tag: t.monospace, fontFamily: "var(--mono)", color: "var(--code)" },
  { tag: t.quote, color: "var(--muted)", fontStyle: "italic" },
  { tag: t.processingInstruction, color: "var(--faint)" },
  { tag: t.contentSeparator, color: "var(--faint)" },
  { tag: [t.meta, t.comment], color: "var(--faint)" },
  // Fenced code, highlighted by the language it names.
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword, t.operatorKeyword], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.atom], color: "var(--syn-number)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--syn-function)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--syn-type)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--syn-property)" },
  { tag: t.lineComment, color: "var(--faint)", fontStyle: "italic" },
  { tag: t.blockComment, color: "var(--faint)", fontStyle: "italic" },
]);

// ---- Markdown formatting, as pure state → transaction functions ----

/**
 * Wrap each selection in `mark`, or unwrap it if it is already wrapped —
 * checked both inside the selection and just outside it, since selecting a
 * bold word by double-click leaves the stars outside. An empty selection
 * gets a pair with the cursor between.
 */
export function toggleWrap(state: EditorState, mark: string): TransactionSpec {
  const n = mark.length;
  return state.changeByRange((range) => {
    const doc = state.doc;
    const text = doc.sliceString(range.from, range.to);
    if (text.length >= 2 * n && text.startsWith(mark) && text.endsWith(mark)) {
      return {
        changes: [{ from: range.from, to: range.from + n }, { from: range.to - n, to: range.to }],
        range: EditorSelection.range(range.from, range.to - 2 * n),
      };
    }
    const before = doc.sliceString(Math.max(0, range.from - n), range.from);
    const after = doc.sliceString(range.to, Math.min(doc.length, range.to + n));
    if (!range.empty && before === mark && after === mark) {
      return {
        changes: [{ from: range.from - n, to: range.from }, { from: range.to, to: range.to + n }],
        range: EditorSelection.range(range.from - n, range.to - n),
      };
    }
    return {
      changes: [{ from: range.from, insert: mark }, { from: range.to, insert: mark }],
      range: EditorSelection.range(range.from + n, range.to + n),
    };
  });
}

/** `[selection](url)` with `url` selected, ready to be typed over. */
export function insertLink(state: EditorState): TransactionSpec {
  return state.changeByRange((range) => {
    const label = state.doc.sliceString(range.from, range.to);
    const isUrl = /^https?:\/\/\S+$/.test(label);
    const insert = isUrl ? `[](${label})` : `[${label}](url)`;
    const start = isUrl ? range.from + 1 : range.from + label.length + 3;
    const end = isUrl ? start : start + 3;
    return { changes: { from: range.from, to: range.to, insert }, range: EditorSelection.range(start, end) };
  });
}

/** Cycle the current line through `#` … `######` and back to plain. */
export function cycleHeading(state: EditorState): TransactionSpec {
  const line = state.doc.lineAt(state.selection.main.head);
  const m = /^(#{1,6})\s+/.exec(line.text);
  const level = m ? m[1].length : 0;
  const next = level >= 6 ? "" : "#".repeat(level + 1) + " ";
  return { changes: { from: line.from, to: line.from + (m ? m[0].length : 0), insert: next } };
}

const run = (f: (s: EditorState) => TransactionSpec): Command => (view) => {
  view.dispatch(view.state.update(f(view.state), { scrollIntoView: true, userEvent: "input" }));
  return true;
};

/**
 * The one change that turns `a` into `b`: everything between their common
 * start and common end. Null when they are the same. Linear, so it is cheap
 * even for a file at the 8 MB read limit.
 */
export function minimalChange(a: string, b: string): { from: number; to: number; insert: string } | null {
  if (a === b) return null;
  const max = Math.min(a.length, b.length);
  let start = 0;
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && a.charCodeAt(a.length - 1 - end) === b.charCodeAt(b.length - 1 - end)) end++;
  // Never split a surrogate pair: CodeMirror positions are UTF-16 units, but
  // half a character is not text.
  if (start > 0 && isHigh(a.charCodeAt(start - 1))) start--;
  if (end > 0 && isLow(a.charCodeAt(a.length - end))) end--;
  return { from: start, to: a.length - end, insert: b.slice(start, b.length - end) };
}
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

export interface EditorHooks {
  onUpdate(u: ViewUpdate): void;
  keys: { key: string; run: Command; shift?: Command; preventDefault?: boolean }[];
  /** The whole state was swapped (a new document, another tab): not an update. */
  replaced?(): void;
}

export interface EditorOptions {
  /** Off for a pane that mirrors another editor: undo belongs to the one it mirrors. */
  history?: boolean;
  dispatchTransactions?(trs: readonly Transaction[], view: EditorView): void;
}

function settingsExt(s: Settings): Extension[] {
  const font = s.editorFont.trim() || "var(--editor-font)";
  return [
    ...(s.lineNumbers ? [lineNumbers()] : []),
    ...(s.wrap ? [EditorView.lineWrapping] : []),
    EditorView.theme({
      "&": { fontSize: `${s.fontSize}px` },
      ".cm-content": { fontFamily: font },
      ".cm-gutters": { fontFamily: "var(--mono)", fontSize: "0.8em" },
    }),
  ];
}

/**
 * What a document's kind brings: for Markdown, its language (front matter as
 * YAML, not a setext heading — which is what plain Markdown makes of
 * `title: x` followed by `---`) and the formatting keys; for plain text,
 * nothing, so `*word*` stays as typed and Ctrl+B adds no stars. One array per
 * kind, made once, so a state can be asked which one it holds.
 */
let kindExts: Record<DocKind, Extension[]> | null = null;
function kindExt(kind: DocKind): Extension[] {
  kindExts ??= {
    markdown: [
      yamlFrontmatter({ content: markdown({ base: markdownLanguage, codeLanguages: languages }) }),
      keymap.of([
        { key: "Mod-b", run: run((s) => toggleWrap(s, "**")) },
        { key: "Mod-i", run: run((s) => toggleWrap(s, "*")) },
        { key: "Mod-`", run: run((s) => toggleWrap(s, "`")) },
        { key: "Mod-Shift-x", run: run((s) => toggleWrap(s, "~~")) },
        { key: "Mod-k", run: run(insertLink) },
        { key: "Mod-h", run: run(cycleHeading) },
      ]),
    ],
    text: [],
  };
  return kindExts[kind];
}

export class Editor {
  readonly view: EditorView;
  private settingsComp = new Compartment();
  private kindComp = new Compartment();
  private kind: DocKind = "markdown";
  private extra: Extension[];
  private history: boolean;

  constructor(parent: HTMLElement, settings: Settings, extra: Extension[], private hooks: EditorHooks, opts: EditorOptions = {}) {
    this.extra = extra;
    this.history = opts.history ?? true;
    this.view = new EditorView({ parent, state: this.state("", settings), dispatchTransactions: opts.dispatchTransactions });
  }

  private settings: Settings | null = null;

  private state(doc: string, s: Settings): EditorState {
    this.settings = s;
    return EditorState.create({
      doc,
      extensions: [
        highlightSpecialChars(),
        ...(this.history ? [history()] : []),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        syntaxHighlighting(prose),
        placeholder("Start writing…"),
        EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
        this.settingsComp.of(settingsExt(s)),
        ...this.extra,
        // The hooks' keys come before the formatting keys, as they always have.
        keymap.of(this.hooks.keys),
        this.kindComp.of(kindExt(this.kind)),
        keymap.of([
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          indentWithTab,
        ]),
        chrome,
        EditorView.updateListener.of((u) => this.hooks.onUpdate(u)),
      ],
    });
  }

  /** A new document is a new state, so undo cannot walk into the last file. */
  load(text: string) {
    this.view.setState(this.state(text, this.settings!));
    this.hooks.replaced?.();
  }

  /**
   * Replace the text but keep the place: used when the file changed on disk
   * under a clean buffer. One change, so it is also one undo step.
   */
  replaceKeepingPlace(text: string) {
    const v = this.view;
    const top = v.scrollDOM.scrollTop;
    const change = minimalChange(v.state.doc.toString(), text);
    if (!change) return;
    // Only the part that differs: a log that grew by a line costs undo
    // history that line, not a second copy of the whole file. The selection
    // moves with it, so text changed above the cursor does not shift it.
    const changes = v.state.changes(change);
    v.dispatch({ changes, selection: mapSelectionThrough(v.state.selection, changes, change) });
    v.scrollDOM.scrollTop = top;
  }

  /**
   * Put back a state taken from `view.state` earlier, undo history and all:
   * how a tab keeps its own. Settings may have changed while it was away.
   */
  restore(state: EditorState) {
    this.view.setState(state);
    this.apply(this.settings!);
    this.hooks.replaced?.();
  }

  /**
   * Read the document as Markdown or as plain text. A reconfigure, not a new
   * state, so undo survives it (Save As to `x.txt` mid-edit). A state put back
   * by `restore` carries its own kind; this checks the state, not a cache.
   */
  setKind(kind: DocKind) {
    this.kind = kind;
    if (this.kindComp.get(this.view.state) === kindExt(kind)) return;
    this.view.dispatch({ effects: this.kindComp.reconfigure(kindExt(kind)) });
  }

  get doc(): Text { return this.view.state.doc; }
  text(): string { return this.view.state.doc.toString(); }

  apply(s: Settings) {
    this.settings = s;
    this.view.dispatch({ effects: this.settingsComp.reconfigure(settingsExt(s)) });
  }

  select(from: number, to: number) {
    this.view.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
    this.view.focus();
  }

  // ---- scroll position as a fractional, 0-based source line ----

  /** The line at the top of the view, or `offset` px below it. */
  topLine(offset = 0): number {
    const v = this.view;
    const top = v.scrollDOM.scrollTop + offset - v.documentPadding.top;
    const block = v.lineBlockAtHeight(Math.max(0, top));
    const line = v.state.doc.lineAt(block.from).number - 1;
    const frac = block.height > 0 ? Math.min(1, Math.max(0, (top - block.top) / block.height)) : 0;
    return line + frac;
  }

  /**
   * Put 0-based source line `line` `margin` px below the top. CodeMirror does
   * the scrolling, because lines it has not drawn yet only have estimated
   * heights, and it corrects the estimate as it goes.
   */
  scrollToLine(line: number, margin = 0) {
    const doc = this.view.state.doc;
    const at = doc.line(Math.min(doc.lines, Math.max(1, line + 1))).from;
    this.view.dispatch({ effects: EditorView.scrollIntoView(at, { y: "start", yMargin: margin }) });
  }

  /** Where `topLine` would read `line`; the caller does the scrolling. */
  heightOfLine(line: number): number {
    const v = this.view;
    const n = Math.min(v.state.doc.lines, Math.max(1, Math.floor(line) + 1));
    const block = v.lineBlockAt(v.state.doc.line(n).from);
    return block.top + (line - Math.floor(line)) * block.height + v.documentPadding.top;
  }
}
