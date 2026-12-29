// The Claude panel: a conversation about the document, docked beside it.
//
// Claude Code does the work (`claude.rs`); this decides what is asked and
// keeps the answers honest about where they apply. Each request is a new
// Claude Code run, so the conversation so far goes with it (`transcript` in
// `assist-text.ts`): that is how "do it" or "shorter" after an answer means
// something. The selection rides along as context, shown as a chip above the
// box, and follows what is selected in the editor or the preview while the
// panel is open.
//
// An edit is never written on its own. A suggested rewrite (from Edit, a quick
// action, or an Ask that Claude answered with a replacement) and each change
// of an Edit document are shown in the document itself (`assist-inline.ts`,
// and a box in the preview), with Accept and Reject there and in the thread.
// Accept applies it as one ordinary transaction, so Ctrl+Z takes it back and
// Harper checks it like any typing. Suggestions are mapped through edits made
// meanwhile; one whose text was edited is dropped and said to be.
//
// Every asynchronous answer (a streamed request, a repaint, an account check,
// a sign-in) is numbered, and one that is no longer the newest of its kind is
// dropped rather than drawn.
//
// Each finished request also goes into the History view: the selection, the
// question, the answer and, for a suggestion, what became of it. Kept in
// memory until mk closes, and saved too (`history.rs`) when Settings says so.
// Conversations are saved after every exchange (`chats.rs`) while Settings →
// Claude → "Keep conversations" is on, the default, and come back when mk
// starts: the thread as it was drawn, and the transcript the next request is
// sent. Suggestions do not come back; their positions belonged to that run.

import { ChangeSet, type ChangeDesc } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import DOMPurify from "dompurify";
import { api, type ChatItem, type ClaudeEvent, type ClaudeStatus, type HistoryEntry, type SavedChat } from "./api";
import { addProposals, dropProposals, onProposalAction, proposalButtons, proposals, type Proposal } from "./assist-inline";
import {
  buildDocumentEdit, buildRequest, cleanReplacement, contextFor, EDITS, MAX_CONTEXT, MAX_DOCUMENT, splitReplacement,
  type Action, type Context, type Turn,
} from "./assist-text";
import { lineHunks } from "./doc-diff";
import { render } from "./markdown";
import type { DocKind } from "./text";

export interface AssistHooks {
  /** The main editor, which holds the document. */
  view(): EditorView;
  /** The document's name, for the prompt. */
  title(): string;
  /** How the document is written, so prompts and the edit copy match it; Markdown when not given. */
  kind?(): DocKind;
  preview: HTMLElement;
  previewShown(): boolean;
  /** Whether the editor is on screen (not preview-only). */
  editorShown(): boolean;
  /** Focus is in something that moves the editor's selection while the editor is on screen (mk's find bar). */
  drivesEditor(): boolean;
  /** Whether the user has turned the assistant on. */
  enabled(): boolean;
  /** Ask to turn it on; resolves true if they did. */
  askToEnable(): Promise<boolean>;
  openLink(href: string): void;
  toast(msg: string): void;
  /** The panel opened or closed. */
  shown(open: boolean): void;
  /** Whether to save the history to disk as well (Settings → Claude). */
  saveHistory(): boolean;
  /** Whether to save conversations so they outlast a restart (Settings → Claude). */
  keepChats(): boolean;
}

interface Target {
  from: number;
  to: number;
  /** The text being replaced, checked again before an edit is applied. */
  original: string;
}

/** What the next request is about. */
type Selected =
  | { kind: "editor"; target: Target }
  /** Selected in the preview: asked about, never rewritten. `near` is where its block starts in the source. */
  | { kind: "preview"; text: string; near: number | null }
  | { kind: "doc" };

type Mode = "ask" | "edit" | "document";

/** A conversation: what was said, and the thread it is drawn in. */
interface Chat {
  id: string;
  title: string;
  turns: Turn[];
  thread: HTMLElement;
  /** When it was last added to, and in which document. */
  time: number;
  doc: string;
  /** A conversation loaded from disk: its thread is drawn when first shown. */
  saved: SavedChat | null;
}

/** The suggestions one answer made, as shown in the thread. */
interface Card {
  ids: number[];
  state: Map<number, "pending" | "accepted" | "rejected" | "stale">;
  rows: Map<number, HTMLElement>;
  el: HTMLElement;
  /** Its answer's turn, which the next request reads: told what became of it. */
  turn: Turn;
  chat: Chat;
  historyId: string | null;
  /** A rewrite of the selection (one suggestion) rather than an Edit document. */
  single: boolean;
}

/** The request in progress. */
interface Live {
  id: number;
  chat: Chat;
  body: HTMLElement;
  msg: HTMLElement;
  mode: Mode;
  action: Action | "document";
  answer: string;
  /** For a rewrite: the text it replaces, followed through edits made meanwhile. */
  target: Target | null;
  /** Whether an Ask may come back as a rewrite. */
  offer: boolean;
  /** For Edit document: the document as sent, and the user's edits since. */
  base?: string;
  since?: ChangeDesc;
}

const QUICK: [Action, string, string][] = [
  ["explain", "Explain", "What does this mean here?"],
  ["define", "Define", "The sense of this word or phrase here"],
  ["clearer", "Clearer", "Rewrite it to read more clearly"],
  ["shorter", "Shorter", "Rewrite it shorter"],
  ["formal", "Formal", "Rewrite it more formally"],
  ["fix", "Fix", "Fix spelling, grammar and punctuation"],
];

/** What each kind of request is called in the history and in a kept session's name. */
const ACTION_LABEL: Record<string, string> = {
  ask: "Ask", edit: "Edit", document: "Edit document",
  ...Object.fromEntries(QUICK.map(([a, l]) => [a, l])),
};
/** Entries kept in memory, like the saved file's own limit (`history.rs` `MAX`). */
const HISTORY_MAX = 100;
/** How much of a selection a message shows and the transcript repeats. */
const EXCERPT = 300;

const PREVIEW_ONLY = "Selected in the preview, so it can be asked about but not rewritten. To rewrite it, select it in the editor.";

/** The entries of both lists, one per id, newest first. */
export function mergeHistory(a: HistoryEntry[], b: HistoryEntry[]): HistoryEntry[] {
  const seen = new Map<string, HistoryEntry>();
  for (const e of [...a, ...b]) if (!seen.has(e.id)) seen.set(e.id, e);
  return [...seen.values()].sort((x, y) => y.time - x.time).slice(0, HISTORY_MAX);
}

/** Whether an entry has `query` in it, ignoring case. */
export function historyMatches(e: HistoryEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [e.doc, e.selection, e.question, e.answer, ACTION_LABEL[e.action] ?? e.action].some((f) => f.toLowerCase().includes(q));
}

/** What an answer may contain: text and its formatting, nothing that loads. */
const ANSWER_TAGS = [
  "p", "br", "hr", "em", "strong", "del", "s", "code", "pre", "kbd", "sub", "sup", "blockquote",
  "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "a", "span",
  "table", "thead", "tbody", "tr", "th", "td", "dl", "dt", "dd",
];

/**
 * Model output is not trusted any more than a document is, and less is
 * allowed: no images, media, styles or forms, so nothing in an answer can
 * load from anywhere (a URL built from the document would carry it away).
 */
export function sanitizeAnswer(html: string): string {
  return DOMPurify.sanitize(html, { ALLOWED_TAGS: ANSWER_TAGS, ALLOWED_ATTR: ["href", "class"] });
}

/** The quick actions whose label starts with what follows a leading "/". */
export function slashMatches(input: string): [Action, string, string][] {
  const m = /^\/(\S*)$/.exec(input.trim());
  if (!m) return [];
  const q = m[1].toLowerCase();
  return QUICK.filter(([a, l]) => a.startsWith(q) || l.toLowerCase().startsWith(q));
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

const excerpt = (s: string, n = EXCERPT) => (s.length > n ? `${s.slice(0, n)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** One line saying what a suggestion card offered and what became of it. */
function cardSummary(card: HTMLElement): string {
  const head = card.querySelector(".as-card-head span")?.textContent ?? "Suggested edit";
  const words: Record<string, string> = { accepted: "accepted", rejected: "rejected", stale: "not applied (the text was edited)", pending: "not reviewed" };
  const states = [...card.querySelectorAll<HTMLElement>(".as-item")].map((r) => words[r.dataset.state ?? "pending"] ?? "not reviewed");
  if (states.length <= 1) return `${head}: ${states[0] ?? "not reviewed"}.`;
  const counts = new Map<string, number>();
  for (const st of states) counts.set(st, (counts.get(st) ?? 0) + 1);
  return `${head}: ${[...counts].map(([st, n]) => `${n} ${st}`).join(", ")}.`;
}

export class Assist {
  private status: ClaudeStatus | null = null;
  private statusRun = 0;
  /** What the next request is about; null when the selection could not be sent (too long). */
  private sel: Selected | null = { kind: "doc" };
  /** Request ids, from a random start: a reloaded page must not reuse an id the Rust side still knows. */
  private run = Math.floor(Math.random() * 0x3fff_ffff);
  private live: Live | null = null;
  private paint = 0;
  /** The sign-in in progress, if any; a newer one makes an older one's outcome stale. */
  private signing = 0;
  private signingNow = false;
  private mode: Mode = "ask";
  private selTimer = 0;

  private chats: Chat[] = [];
  private chat!: Chat;
  private nextProposal = 1;
  private cards = new Map<number, Card>();

  private titleEl = h("span", "as-title");
  private account = h("span", "as-account");
  private chatsBtn = h("button", "small", "Chats");
  private chatsMenu = h("div", "as-chats");
  private threadBox = h("div", "as-threadbox");
  private ctxChip = h("span", "as-ctx");
  private note = h("div", "as-note");
  private input = h("textarea", "as-input");
  private slash = h("div", "as-slash");
  private slashAt = 0;
  private modeBtns = new Map<Mode, HTMLButtonElement>();
  private sendBtn = h("button", "primary as-send", "Send");
  private stopBtn = h("button", "as-send", "Stop");
  /** The account's state and the sign-in card: kept apart from answers, so clearing one never loses the other. */
  private acct = h("div", "as-acct");

  /** Requests finished since mk started, newest first. */
  private session: HistoryEntry[] = [];
  private histBtn = h("button", "small", "History");
  private main = h("div", "as-main");
  private hist = h("div", "as-history");
  private histList = h("div", "as-hlist");
  private histSearch = h("input", "as-hsearch");
  private histWhere = h("div", "as-hint");
  private histClear = h("button", "", "Clear");
  private histShown: HistoryEntry[] = [];
  private histRun = 0;

  constructor(private el: HTMLElement, private hooks: AssistHooks) {
    onProposalAction((id, accept) => this.act(id, accept));

    const close = h("button", "icon small", "✕");
    close.dataset.tip = "Close (Esc)";
    close.onclick = () => this.close();
    const newBtn = h("button", "small", "New");
    newBtn.dataset.tip = "Start a new conversation";
    newBtn.onclick = () => this.newChat();
    this.chatsBtn.dataset.tip = "Conversations since mk started";
    this.chatsBtn.onclick = () => this.toggleChats();
    this.histBtn.dataset.tip = "Earlier questions and answers";
    this.histBtn.onclick = () => (this.hist.hidden ? void this.showHistory() : this.hideHistory());
    const head = h("header");
    const who = h("div", "as-who");
    who.append(this.titleEl, this.account);
    head.append(who, this.chatsBtn, newBtn, this.histBtn, close);
    this.chatsMenu.hidden = true;

    this.threadBox.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
      if (!a) return;
      e.preventDefault();
      this.hooks.openLink(a.getAttribute("href") ?? "");
    });

    // ---- the composer
    const ctxRow = h("div", "as-ctxrow");
    ctxRow.append(this.ctxChip);
    this.input.rows = 2;
    this.input.placeholder = "Ask Claude… (/ for quick actions)";
    this.input.spellcheck = false;
    this.input.oninput = () => this.drawSlash();
    this.input.onkeydown = (e) => this.onInputKey(e);
    this.slash.hidden = true;
    const seg = h("div", "as-mode");
    for (const [m, label, tip] of [
      ["ask", "Ask", "Ask about it; Claude may offer an edit (Enter)"],
      ["edit", "Edit", "Rewrite the selection as you describe (Ctrl+Enter)"],
      ["document", "Document", "Change the whole document as you describe; you review each change (Ctrl+Shift+Enter)"],
    ] as const) {
      const b = h("button", "", label);
      b.title = tip;
      b.onclick = () => { this.setMode(m); this.input.focus(); };
      this.modeBtns.set(m, b);
      seg.append(b);
    }
    this.setMode("ask");
    const slashBtn = h("button", "as-slashbtn", "/");
    slashBtn.title = "Quick actions: Explain, Define, Clearer, Shorter, Formal, Fix";
    slashBtn.onclick = () => { this.input.value = "/"; this.input.focus(); this.drawSlash(); };
    this.sendBtn.onclick = () => this.submit();
    this.stopBtn.onclick = () => this.stop(true);
    this.stopBtn.hidden = true;
    const row = h("div", "as-row");
    row.append(seg, slashBtn, h("span", "as-grow"), this.sendBtn, this.stopBtn);
    const box = h("div", "as-box");
    box.append(this.input, row);
    const composer = h("div", "as-composer");
    composer.append(this.slash, ctxRow, this.note, box);

    this.main.append(this.acct, this.threadBox, composer);
    this.buildHistory();
    el.replaceChildren(head, this.chatsMenu, this.main, this.hist);
    this.newChat();
    this.drawContext();

    // A selection made in the preview while the panel is open becomes the context.
    document.addEventListener("selectionchange", () => {
      if (!this.isOpen || this.hooks.editorShown() && this.hooks.view().hasFocus) return;
      const s = window.getSelection();
      if (!s || s.isCollapsed || !this.hooks.previewShown() || !this.hooks.preview.contains(s.anchorNode)) return;
      this.soon(() => this.capture(false));
    });
  }

  get isOpen() { return !this.el.hidden; }

  /** Ctrl+J: take what is selected now and open the panel on it. */
  async open() {
    // Where the user is now, before a turn-on question takes the window's focus.
    const inEditor = this.editorFocused();
    if (!this.hooks.enabled() && !(await this.hooks.askToEnable())) return;
    this.capture(inEditor);
    this.hideHistory();
    this.el.hidden = false;
    this.hooks.shown(true);
    this.input.focus();
    this.scrollThread();
    // Asked again each time: a sign-in or sign-out in a terminal is not
    // something mk hears about otherwise.
    if (!this.signingNow) this.status = null;
    void this.checkAccount();
  }

  /** Close the panel, stopping whatever it was doing, a sign-in included. The conversation stays. */
  close() {
    this.stop();
    this.cancelSignIn();
    this.closeSlash();
    this.chatsMenu.hidden = true;
    this.el.hidden = true;
    this.hooks.shown(false);
    this.hooks.view().focus();
  }

  /** Esc: close the innermost thing the panel has open. Returns false when that is the panel itself. */
  escape(): boolean {
    if (!this.slash.hidden) { this.closeSlash(); return true; }
    if (!this.chatsMenu.hidden) { this.chatsMenu.hidden = true; return true; }
    return false;
  }

  /** The editor's selection moved while it had focus: it is the context now, if something is selected. */
  selectionChanged() {
    if (!this.isOpen) return;
    this.soon(() => {
      const view = this.hooks.view();
      if (!view.state.selection.main.empty && view.hasFocus) this.capture(true);
    });
  }

  private soon(fn: () => void) {
    window.clearTimeout(this.selTimer);
    this.selTimer = window.setTimeout(fn, 120);
  }

  /** The editor changed: follow the selection and the text an edit would replace, or let them go. */
  changed(changes: ChangeDesc) {
    if (changes.empty) return;
    const live = this.live;
    if (live?.since) live.since = live.since.composeDesc(changes);
    if (live?.target) live.target = this.follow(live.target, changes);
    if (this.sel?.kind === "editor") {
      const t = this.follow(this.sel.target, changes);
      // Its text was edited: the context is the document until something is selected again.
      if (!t) { this.sel = { kind: "doc" }; this.drawContext(); }
      else this.sel.target = t;
    }
    if (this.cards.size) this.checkCards();
  }

  private follow(t: Target, changes: ChangeDesc): Target | null {
    if (changes.touchesRange(t.from, t.to)) return null;
    return { ...t, from: changes.mapPos(t.from, 1), to: changes.mapPos(t.to, -1) };
  }

  /** Another tab is showing: what was selected and suggested belongs to the one that left. */
  docSwitched() {
    this.stop();
    this.sel = { kind: "doc" };
    this.drawContext();
    this.setNote("");
    // A tab's saved state may still hold suggestions from before it was left.
    const view = this.hooks.view();
    if (proposals(view.state).length) view.dispatch({ effects: dropProposals.of(null) });
    for (const card of this.cards.values()) {
      for (const [id, s] of card.state) if (s === "pending") card.state.set(id, "stale");
      this.drawCard(card, "Left behind when another tab was shown.");
    }
    this.cards.clear();
  }

  /** Program, account or model changed in Settings. */
  settingsChanged() {
    if (this.signingNow) return;
    this.status = null;
    if (this.isOpen) void this.checkAccount();
  }

  // ---------------------------------------------------------------- what is asked about

  /**
   * The editor's selection is what the user is working on: its text has focus,
   * or one of its own panels, or mk's find bar, which selects matches in it.
   */
  private editorFocused() {
    const view = this.hooks.view();
    const active = document.activeElement;
    return view.hasFocus || this.hooks.drivesEditor()
      || (!!active && active !== document.body && view.dom.contains(active));
  }

  private capture(inEditor: boolean) {
    const view = this.hooks.view();
    const sel = window.getSelection();
    const inPreview = this.hooks.previewShown() && !inEditor && sel && !sel.isCollapsed
      && this.hooks.preview.contains(sel.anchorNode);

    this.setNote("");
    if (inPreview) {
      // Asked about, never rewritten: what the preview shows cannot be traced
      // back to one exact place in the Markdown (marks, link targets, escapes,
      // entities and line breaks all differ), and an edit must not guess.
      const text = sel!.toString().trim();
      const start = sel!.getRangeAt(0).startContainer;
      const el = start instanceof Element ? start : start.parentElement;
      const line = Number(el?.closest<HTMLElement>("[data-line]")?.dataset.line);
      const near = Number.isInteger(line) && line >= 0 && line < view.state.doc.lines ? view.state.doc.line(line + 1).from : null;
      this.sel = this.tooLong(text) ? null : { kind: "preview", text, near };
    } else if (inEditor) {
      // Only a selection or cursor the user is in now. An old selection in an
      // editor that has lost focus (or is hidden, in preview-only view) is not
      // what they are looking at, and must not become something to rewrite.
      const main = view.state.selection.main;
      const range = main.empty ? view.state.wordAt(main.head) : { from: main.from, to: main.to };
      const text = range ? view.state.sliceDoc(range.from, range.to) : "";
      this.sel = !range || !text ? { kind: "doc" } : this.tooLong(text) ? null : { kind: "editor", target: { ...range, original: text } };
    } else {
      this.sel = { kind: "doc" };
    }
    this.drawContext();
  }

  private tooLong(text: string) {
    if (text.length <= MAX_CONTEXT) return false;
    this.setNote(`The selection is ${text.length.toLocaleString()} characters; at most ${MAX_CONTEXT.toLocaleString()} can be sent. Select less.`);
    return true;
  }

  /** The selected text, as the chip and the transcript show it. */
  private selText(): string {
    const s = this.sel;
    return !s ? "" : s.kind === "editor" ? s.target.original : s.kind === "preview" ? s.text : "";
  }

  private drawContext() {
    const s = this.sel;
    this.ctxChip.replaceChildren();
    this.ctxChip.classList.toggle("on", !!s && s.kind !== "doc");
    if (!s) { this.ctxChip.append(h("span", "", "Selection too long")); return; }
    if (s.kind === "doc") {
      this.ctxChip.append(h("span", "", "Whole document"));
      this.ctxChip.title = "Nothing selected: Claude is sent the document (around the cursor, if it is long). Select text in the editor or the preview to ask about it.";
      return;
    }
    const where = s.kind === "editor" ? `Line ${this.hooks.view().state.doc.lineAt(s.target.from).number}` : "Preview";
    this.ctxChip.append(h("b", "", `❝ ${where}`), h("span", "as-ctx-text", excerpt(oneLine(this.selText()), 60)));
    this.ctxChip.title = excerpt(this.selText(), 600);
    const x = h("button", "as-ctx-x", "✕");
    x.title = "Ask about the whole document instead";
    x.onclick = () => { this.sel = { kind: "doc" }; this.setNote(""); this.drawContext(); this.input.focus(); };
    this.ctxChip.append(x);
  }

  /** The context for a request, built from the document as it is now. */
  private context(): Context | null {
    const s = this.sel;
    if (!s) return null;
    const src = this.hooks.view().state.doc.toString();
    const title = this.hooks.title();
    const kind = this.hooks.kind?.() ?? "markdown";
    const at = (from: number, to: number) => contextFor(src, from, to, title, MAX_CONTEXT, kind);
    if (s.kind === "editor") return at(s.target.from, s.target.to);
    if (s.kind === "preview") {
      const base = s.near === null || s.near > src.length ? { ...at(0, 0), heading: null } : at(s.near, s.near);
      return { ...base, selection: s.text };
    }
    return { ...at(0, 0), heading: null, selection: "" };
  }

  // ---------------------------------------------------------------- the composer

  private setMode(m: Mode) {
    this.mode = m;
    for (const [k, b] of this.modeBtns) b.classList.toggle("on", k === m);
    this.input.placeholder = m === "ask" ? "Ask Claude… (/ for quick actions)"
      : m === "edit" ? "Say how to rewrite the selection…" : "Say how to change the document…";
  }

  private onInputKey(e: KeyboardEvent) {
    const items = this.slash.hidden ? [] : [...this.slash.children] as HTMLElement[];
    if (items.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      this.slashAt = (this.slashAt + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      items.forEach((it, i) => it.classList.toggle("on", i === this.slashAt));
      return;
    }
    if (items.length && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
      e.preventDefault();
      items[this.slashAt]?.click();
      return;
    }
    if (e.key !== "Enter" || (e.shiftKey && !(e.ctrlKey || e.metaKey))) return;
    e.preventDefault();
    if (e.shiftKey) { void this.editDocument(); return; }
    if (e.ctrlKey || e.metaKey) { void this.send("edit"); return; }
    this.submit();
  }

  private submit() {
    if (this.mode === "document") void this.editDocument();
    else void this.send(this.mode);
  }

  private drawSlash() {
    const found = slashMatches(this.input.value);
    if (!found.length) { this.closeSlash(); return; }
    this.slashAt = Math.min(this.slashAt, found.length - 1);
    this.slash.replaceChildren(...found.map(([action, , tip], i) => {
      const it = h("button", i === this.slashAt ? "on" : "");
      it.append(h("b", "", `/${action}`), h("span", "", tip));
      it.onmousedown = (e) => e.preventDefault();
      it.onclick = () => { this.input.value = ""; this.closeSlash(); void this.send(action); };
      return it;
    }));
    this.slash.hidden = false;
  }

  private closeSlash() {
    this.slash.hidden = true;
    this.slashAt = 0;
  }

  // ---------------------------------------------------------------- conversations

  private newChat() {
    // An empty conversation is reused rather than piled up.
    if (this.chat && !this.chat.turns.length) { this.showChat(this.chat); this.input.focus(); return; }
    const chat: Chat = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      title: "New conversation", turns: [], thread: this.emptyThread(), time: Date.now(), doc: this.hooks.title(), saved: null,
    };
    this.chats.unshift(chat);
    this.showChat(chat);
    this.input.focus();
  }

  private emptyThread() {
    const thread = h("div", "as-thread");
    thread.append(h("div", "as-empty",
      "Ask about the selection or the whole document. Follow-ups carry on from earlier answers. Type / for Explain, Define, Clearer, Shorter, Formal and Fix."));
    return thread;
  }

  private showChat(chat: Chat) {
    if (chat.saved) this.drawSaved(chat);
    this.chat = chat;
    this.titleEl.textContent = chat.title;
    this.titleEl.title = chat.title;
    this.threadBox.replaceChildren(chat.thread);
    this.chatsMenu.hidden = true;
    this.hideHistory();
    this.scrollThread();
  }

  /**
   * Saved conversations, after this run's own; the newest is shown if nothing
   * has been asked yet. Called once after construction (async work does not
   * belong in a constructor, SonarQube S7059).
   */
  async loadChats() {
    if (!this.hooks.keepChats()) return;
    const saved = await api.chatsGet().catch((err) => { this.hooks.toast(`Saved conversations could not be read: ${String(err)}`); return []; });
    const known = new Set(this.chats.map((c) => c.id));
    const loaded = saved.filter((c) => !known.has(c.id) && c.turns.length).map((c): Chat => ({
      id: c.id, title: c.title || "Conversation", time: c.time, doc: c.doc,
      turns: c.turns.map((t) => ({ role: t.role === "you" ? "you" : "claude", text: t.text })),
      thread: h("div", "as-thread"), saved: c,
    }));
    this.chats.push(...loaded);
    const empty = this.chat && !this.chat.turns.length && !this.live;
    if (empty && loaded.length) {
      this.chats = this.chats.filter((c) => c !== this.chat);
      this.showChat(loaded[0]);
    }
  }

  /** Draw a saved conversation's thread as it was. */
  private drawSaved(chat: Chat) {
    const saved = chat.saved!;
    chat.saved = null;
    for (const m of saved.messages) {
      if (m.role === "you") {
        const you = h("div", "as-msg you");
        if (m.ctx) you.append(h("div", "as-msg-ctx", m.ctx));
        you.append(h("div", "as-msg-text", m.text));
        chat.thread.append(you);
        continue;
      }
      const msg = h("div", "as-msg claude");
      msg.dataset.md = m.text;
      const body = h("div", "as-out");
      body.innerHTML = sanitizeAnswer(render(m.text));
      for (const line of m.note.split("\n").filter(Boolean)) body.append(h("div", "as-hint", line));
      msg.append(h("div", "as-msg-who", "Claude"), body);
      chat.thread.append(msg);
    }
  }

  /** Save a conversation as the thread shows it now (Settings → Claude → Keep conversations). */
  private persist(chat: Chat) {
    // Not one drawn from disk and never shown, and not one deleted meanwhile.
    if (!chat.turns.length || chat.saved || !this.chats.includes(chat)) return;
    chat.time = Date.now();
    chat.doc = this.hooks.title();
    if (!this.hooks.keepChats()) return;
    const messages: ChatItem[] = [...chat.thread.querySelectorAll<HTMLElement>(".as-msg")].map((el) => {
      if (el.classList.contains("you")) {
        return { role: "you", text: el.querySelector(".as-msg-text")?.textContent ?? "", ctx: el.querySelector(".as-msg-ctx")?.textContent ?? "", note: "" };
      }
      // What is said under the answer, in order: hints, errors, a suggestion and its fate.
      const notes: string[] = [];
      for (const c of el.querySelector(".as-out")?.children ?? []) {
        if (c.classList.contains("as-hint") || c.classList.contains("as-error")) notes.push(c.textContent ?? "");
        else if (c.classList.contains("as-new")) notes.push(`Suggested text: ${c.textContent ?? ""}`);
        else if (c.classList.contains("as-card")) notes.push(cardSummary(c as HTMLElement));
      }
      return { role: "claude", text: el.dataset.md ?? "", ctx: "", note: notes.filter(Boolean).join("\n") };
    });
    const turns: ChatItem[] = chat.turns.map((t) => ({ role: t.role, text: t.text, ctx: "", note: "" }));
    void api.chatsPut({ id: chat.id, title: chat.title, time: chat.time, doc: chat.doc, messages, turns })
      .catch((err) => this.hooks.toast(`The conversation could not be saved: ${String(err)}`));
  }

  private toggleChats() {
    if (!this.chatsMenu.hidden) { this.chatsMenu.hidden = true; return; }
    this.drawChats();
    this.chatsMenu.hidden = false;
  }

  private drawChats() {
    const shown = this.chats.filter((c) => c.turns.length || c === this.chat).sort((a, b) => b.time - a.time);
    const items = shown.map((c) => {
      const row = h("div", `as-chat${c === this.chat ? " on" : ""}`);
      const open = h("button", "as-chat-open");
      const n = Math.ceil(c.turns.length / 2);
      const when = new Date(c.time);
      open.append(h("span", "", c.title),
        h("small", "", `${when.toLocaleDateString(undefined, { month: "short", day: "numeric" })}${c.doc ? ` · ${c.doc}` : ""} · ${n} ${n === 1 ? "question" : "questions"}`));
      open.onclick = () => this.showChat(c);
      row.append(open);
      if (c.turns.length) {
        const del = h("button", "as-chat-del", "✕");
        del.title = "Delete this conversation";
        del.onclick = () => this.deleteChat(c);
        row.append(del);
      }
      return row;
    });
    const foot = h("div", "as-chats-foot");
    foot.append(h("span", "as-hint", this.hooks.keepChats() ? "Saved in assist-chats.json, the last 50." : "Kept until mk closes. Settings → Claude → Keep conversations saves them."));
    if (shown.some((c) => c.turns.length)) {
      const clear = h("button", "", "Delete all");
      clear.onclick = () => {
        if (clear.textContent === "Delete all") { clear.textContent = "Delete all?"; clear.classList.add("danger"); return; }
        void this.deleteAll();
      };
      foot.append(clear);
    }
    this.chatsMenu.replaceChildren(...items, foot);
  }

  private deleteChat(c: Chat) {
    if (this.live?.chat === c) this.stop();
    this.chats = this.chats.filter((x) => x !== c);
    void api.chatsDelete(c.id).catch((err) => this.hooks.toast(`The conversation could not be deleted: ${String(err)}`));
    if (c === this.chat) {
      const next = this.chats.find((x) => x.turns.length);
      if (next) this.showChat(next);
      else { this.chat = undefined as unknown as Chat; this.newChat(); }
    }
    // The list stays open, to delete another.
    this.drawChats();
    this.chatsMenu.hidden = false;
  }

  private async deleteAll() {
    await this.forgetChats().then(() => this.hooks.toast("Conversations deleted"))
      .catch((err) => this.hooks.toast(`Saved conversations could not be deleted: ${String(err)}`));
  }

  /**
   * Delete every conversation: the panel's, then the saved file. The panel's
   * go first, and a request still running is stopped, so nothing left in
   * memory is saved back afterwards (`persist` skips a chat no longer listed).
   */
  async forgetChats() {
    this.stop();
    this.chats = [];
    this.chat = undefined as unknown as Chat;
    this.newChat();
    await api.chatsClear();
  }

  private scrollThread() {
    this.threadBox.scrollTop = this.threadBox.scrollHeight;
  }

  /** Add your message to the thread, and Claude's (empty, to stream into). */
  private addExchange(chat: Chat, said: string, selection: string): { msg: HTMLElement; body: HTMLElement } {
    chat.thread.querySelector(".as-empty")?.remove();
    const you = h("div", "as-msg you");
    if (selection) you.append(h("div", "as-msg-ctx", `❝ ${excerpt(oneLine(selection), 90)}`));
    you.append(h("div", "as-msg-text", said));
    const msg = h("div", "as-msg claude");
    const body = h("div", "as-out");
    body.append(h("div", "as-wait", "Thinking…"));
    msg.append(h("div", "as-msg-who", "Claude"), body);
    chat.thread.append(you, msg);
    if (chat.title === "New conversation") {
      chat.title = excerpt(oneLine(said), 48);
      if (chat === this.chat) { this.titleEl.textContent = chat.title; this.titleEl.title = chat.title; }
    }
    if (chat === this.chat) this.scrollThread();
    return { msg, body };
  }

  /** What the transcript says you said: the message, and what it was about. */
  private youTurn(said: string, selection: string): Turn {
    return { role: "you", text: selection ? `${said}\n[About the selected text: "${excerpt(selection, 600)}"]` : said };
  }

  // ---------------------------------------------------------------- asking

  private async send(action: Action) {
    // Turned off since the panel opened: nothing more is sent.
    if (!this.hooks.enabled()) { this.close(); return; }
    if (this.live) { this.setNote("Wait for this answer, or press Stop."); return; }
    const ctx = this.context();
    if (!ctx) return;
    const s = this.sel!;
    const target = s.kind === "editor" ? { ...s.target } : null;
    if (EDITS.has(action) && !target) {
      this.setNote(s.kind === "preview" ? PREVIEW_ONLY : "Select the text to rewrite in the editor first.");
      return;
    }
    if ((action === "explain" || action === "define") && !ctx.selection) {
      this.setNote("Select the text to explain first.");
      return;
    }
    const instruction = action === "ask" || action === "edit" ? this.input.value.trim() : "";
    if ((action === "ask" || action === "edit") && !instruction) {
      this.input.focus();
      this.setNote(action === "ask" ? "Type a question first." : "Say how to change it first.");
      return;
    }
    this.setNote("");
    this.closeSlash();
    const chat = this.chat;
    const offer = action === "ask" && !!target;
    const req = buildRequest(action, ctx, instruction, chat.turns, offer);
    const said = instruction || ACTION_LABEL[action];
    this.input.value = "";
    const { msg, body } = this.addExchange(chat, said, ctx.selection);
    chat.turns.push(this.youTurn(said, ctx.selection));
    const id = ++this.run;
    const live: Live = { id, chat, body, msg, mode: req.edit ? "edit" : "ask", action, answer: "", target: req.edit || offer ? target : null, offer };
    this.live = live;
    this.busy(true);

    const got = await this.stream(live, (on) => api.claudeAsk(id, req.system, req.prompt, (e) => on(e), `${ACTION_LABEL[action] ?? action} · ${ctx.title}`));
    if (!got) return;
    const asked = { selection: target?.original ?? ctx.selection, question: instruction };
    if (req.edit) {
      const text = cleanReplacement(live.answer, target!.original);
      body.replaceChildren();
      const turn: Turn = { role: "claude", text: `<replacement>${text}</replacement>` };
      chat.turns.push(turn);
      const historyId = this.record({ action, ...asked, answer: text, outcome: text === target!.original ? "no change suggested" : "suggested" });
      this.offerRewrite(live, text, turn, historyId);
      return;
    }
    // Split even when no edit was offered: a conversation that had one may get another.
    const split = splitReplacement(live.answer);
    body.innerHTML = sanitizeAnswer(render(split.note));
    msg.dataset.md = split.note;
    const turn: Turn = { role: "claude", text: live.answer };
    chat.turns.push(turn);
    if (split.replacement !== null) {
      const orig = live.target?.original ?? ctx.selection;
      const text = cleanReplacement(split.replacement, orig);
      const historyId = this.record({ action, ...asked, answer: live.answer, outcome: text === orig ? "no change suggested" : "suggested" });
      this.offerRewrite(live, text, turn, historyId);
    } else {
      if (split.open) body.append(h("div", "as-hint", "The suggested edit was cut off, so there is nothing to apply."));
      this.record({ action, ...asked, answer: live.answer, outcome: "" });
    }
    this.scrollIf(chat);
  }

  private onEvent(live: Live, e: ClaudeEvent, got: { failed: { code: string; message: string } | null; final: string }) {
    if (this.live !== live) return;
    if (e.kind === "text") { live.answer += e.text; this.schedulePaint(live); }
    else if (e.kind === "tool") {
      // What it says before and after a tool call are separate paragraphs.
      if (live.answer && !live.answer.endsWith("\n\n")) live.answer += "\n\n";
      if (!live.answer) live.body.replaceChildren(h("div", "as-wait", live.mode === "document"
        ? (e.name === "Edit" ? "Editing the document…" : "Reading the document…") : `Using ${e.name}…`));
    } else if (e.kind === "failed") got.failed = { code: e.code, message: e.message };
    else if (!e.isError) got.final = e.result;
    else got.failed ??= { code: "error", message: e.result };
  }

  /**
   * Run a request to its end. Resolves with what came back, or null when it
   * failed, was stopped or was overtaken (the message then says so already).
   */
  private async stream<T>(live: Live, call: (onEvent: (e: ClaudeEvent) => void) => Promise<T>): Promise<{ result: T } | null> {
    const got: { failed: { code: string; message: string } | null; final: string } = { failed: null, final: "" };
    let result: T;
    try {
      result = await call((e) => this.onEvent(live, e, got));
    } catch (err) {
      if (this.live !== live) return null;
      this.endRun();
      this.fail(live, String(err));
      return null;
    }
    if (this.live !== live) return null;
    this.endRun();
    if (got.failed) { this.failed(live, got.failed); return null; }
    if (!live.answer.trim() && got.final) live.answer = got.final;
    if (this.status && !this.status.loggedIn) { this.status = null; void this.checkAccount(); }
    return { result };
  }

  /**
   * The current request is over: no more paints for it. Its conversation is
   * saved once what follows has drawn the outcome (the same task, so a
   * timeout runs after it).
   */
  private endRun() {
    const chat = this.live?.chat;
    if (chat) window.setTimeout(() => this.persist(chat), 0);
    this.live = null;
    if (this.paint) { cancelAnimationFrame(this.paint); this.paint = 0; }
    this.busy(false);
  }

  /** Stop the current request. `byUser` leaves a word that it was stopped. */
  private stop(byUser = false) {
    const live = this.live;
    if (!live) return;
    void api.claudeCancel(live.id).catch(() => {});
    this.endRun();
    // The question stays in the thread; the transcript says it went unanswered.
    live.chat.turns.push({ role: "claude", text: "[Stopped before answering.]" });
    if (!live.answer || live.mode !== "ask") live.body.replaceChildren();
    else live.msg.dataset.md = splitReplacement(live.answer).note;
    live.body.append(h("div", "as-hint", byUser ? "Stopped." : "Stopped: the panel was closed or another tab was shown."));
  }

  private busy(on: boolean) {
    this.stopBtn.hidden = !on;
    this.sendBtn.hidden = on;
  }

  private schedulePaint(live: Live) {
    if (this.paint) return;
    this.paint = requestAnimationFrame(() => {
      this.paint = 0;
      // A frame that outlived its request draws nothing.
      if (this.live === live) this.paintLive(live);
    });
  }

  private paintLive(live: Live) {
    if (live.mode === "edit") {
      live.body.replaceChildren(h("div", "as-new", live.answer));
    } else {
      const split = splitReplacement(live.answer);
      live.body.innerHTML = sanitizeAnswer(render(split.note));
      if (split.open || split.replacement !== null) live.body.append(h("div", "as-wait", "Writing a suggested edit…"));
    }
    this.scrollIf(live.chat);
  }

  private scrollIf(chat: Chat) {
    if (chat !== this.chat) return;
    const b = this.threadBox;
    // Follow the answer only when already at the bottom: reading higher up is not interrupted.
    if (b.scrollHeight - b.scrollTop - b.clientHeight < 120) this.scrollThread();
  }

  private fail(live: Live, msg: string) {
    live.chat.turns.push({ role: "claude", text: "[No answer: it failed.]" });
    live.body.replaceChildren(h("div", "as-error", msg));
  }

  private failed(live: Live, f: { code: string; message: string }) {
    if (f.code === "authentication_failed") {
      live.chat.turns.push({ role: "claude", text: "[No answer: not signed in.]" });
      live.body.replaceChildren(h("div", "as-hint", "Claude Code is not signed in."));
      this.status = this.status ? { ...this.status, loggedIn: false } : null;
      this.showAccount();
      if (!this.signingNow) this.showSignedOut();
      return;
    }
    this.fail(live, f.message || `Claude Code could not answer (${f.code}).`);
  }

  // ---------------------------------------------------------------- suggestions

  /** Show a rewrite of the selection in the document, if it still has a place to go. */
  private offerRewrite(live: Live, text: string, turn: Turn, historyId: string) {
    const t = live.target;
    const orig = t?.original ?? "";
    if ((t && text === orig) || !text.trim()) {
      live.body.append(h("div", "as-hint", text === orig ? "Claude suggests leaving it as it is." : "Claude suggested no text."));
      return;
    }
    if (!t) {
      // Shown so it is not lost, but with nowhere certain to put it.
      live.body.append(h("div", "as-new", text), h("div", "as-hint", live.offer || live.mode === "edit"
        ? "The selected text was edited since, so this can no longer be put in its place."
        : "Nothing was selected in the editor, so there is no place to put this. Select the text it replaces and ask again, or copy it."));
      const copy = h("button", "", "Copy");
      copy.onclick = () => void navigator.clipboard.writeText(text).then(() => this.hooks.toast("Copied"));
      live.body.append(copy);
      this.settleHistory(historyId, "not applied");
      return;
    }
    this.propose(live, [{ from: t.from, to: t.to, original: t.original, insert: text }], turn, historyId, true);
  }

  /** Put suggestions in the document and a card for them in the thread. */
  private propose(live: Live, items: Omit<Proposal, "id">[], turn: Turn, historyId: string, single: boolean) {
    const placed: Proposal[] = items.map((p) => ({ ...p, id: this.nextProposal++ }));
    const card: Card = { ids: placed.map((p) => p.id), state: new Map(), rows: new Map(), el: h("div", "as-card"), turn, chat: live.chat, historyId, single };
    for (const p of placed) { card.state.set(p.id, "pending"); this.cards.set(p.id, card); }
    this.buildCard(card, placed);
    live.body.append(card.el);
    this.hooks.view().dispatch({ effects: addProposals.of(placed) });
    this.paintPreview();
    this.scrollIf(live.chat);
    const first = placed[0];
    if (first && !this.visibleInDoc(first.from)) this.reveal(first.id);
  }

  private buildCard(card: Card, placed: Proposal[]) {
    const doc = this.hooks.view().state.doc;
    const head = h("div", "as-card-head");
    head.append(h("span", "", card.single ? "Suggested edit" : `${placed.length} ${placed.length === 1 ? "change" : "changes"} to the document`),
      h("span", "as-card-state"));
    card.el.append(head);
    const list = h("div", "as-card-list");
    for (const p of placed) {
      const row = h("div", "as-item");
      const what = !p.original ? "added" : !p.insert ? "removed" : "changed";
      const top = h("div", "as-item-head");
      const where = h("button", "as-link", `Line ${doc.lineAt(p.from).number}, ${what}`);
      where.title = "Show it in the document";
      where.onclick = () => this.reveal(p.id);
      top.append(where, h("span", "as-item-state"));
      const acts = proposalButtons(p.id, "as-item-acts");
      top.append(acts);
      // As text: what the model wrote is shown here, never rendered.
      const diff = h("details", "as-diff");
      diff.append(h("summary", "", "Show the change here"));
      if (p.original) diff.append(h("pre", "as-del", p.original.replace(/\n$/, "")));
      if (p.insert) diff.append(h("pre", "as-ins", p.insert.replace(/\n$/, "")));
      row.append(top, diff);
      card.rows.set(p.id, row);
      list.append(row);
    }
    card.el.append(list);
    if (placed.length > 1) {
      const all = h("div", "as-row");
      const yes = h("button", "primary", "Accept all");
      yes.onclick = () => this.actAll(card, true);
      const no = h("button", "", "Reject all");
      no.onclick = () => this.actAll(card, false);
      all.append(yes, no);
      card.el.append(all);
    }
    card.el.append(h("div", "as-hint as-card-note", "Shown in the document: accept or reject it there or here. Ctrl+Z undoes an accepted one."));
  }

  private drawCard(card: Card, note?: string) {
    const states = [...card.state.values()];
    const pending = states.filter((s) => s === "pending").length;
    const label: Record<string, string> = { accepted: "Accepted", rejected: "Rejected", stale: "Its text was edited", pending: "" };
    for (const [id, s] of card.state) {
      const row = card.rows.get(id);
      if (!row) continue;
      row.dataset.state = s;
      row.querySelector(".as-item-state")!.textContent = label[s];
      const acts = row.querySelector<HTMLElement>(".as-item-acts");
      if (acts) acts.hidden = s !== "pending";
    }
    card.el.querySelectorAll<HTMLElement>(".as-row").forEach((r) => (r.hidden = pending < 2));
    const accepted = states.filter((s) => s === "accepted").length;
    card.el.querySelector(".as-card-state")!.textContent = pending ? (states.length > 1 ? `${pending} to review` : "") : "Done";
    const hint = card.el.querySelector(".as-card-note")!;
    if (note) hint.textContent = note;
    else if (!pending) hint.textContent = accepted ? "Ctrl+Z undoes it." : "";
    card.el.classList.toggle("done", !pending);
    if (pending) { this.persist(card.chat); return; }
    // Settled: told to the history, and to the next request.
    const outcome = card.single
      ? states[0] === "accepted" ? "accepted" : states[0] === "stale" ? "not applied" : "discarded"
      : accepted ? `applied ${accepted} of ${states.length}` : "none applied";
    if (card.historyId) { this.settleHistory(card.historyId, outcome); card.historyId = null; }
    if (!card.turn.text.includes("\n[The person ")) {
      card.turn.text += card.single
        ? `\n[The person ${outcome === "accepted" ? "accepted the replacement; the document now has it" : outcome === "discarded" ? "rejected the replacement" : "could not apply the replacement: the text had been edited"}.]`
        : `\n[The person ${accepted ? `applied ${accepted} of the ${states.length} changes` : "applied none of the changes"}.]`;
    }
    this.persist(card.chat);
  }

  /** Accept or reject one suggestion (from the editor, the preview or the thread). */
  private act(id: number, accept: boolean) {
    const card = this.cards.get(id);
    const view = this.hooks.view();
    if (!card) {
      // A suggestion nobody is following (left in a tab's saved state): just let it go.
      view.dispatch({ effects: dropProposals.of([id]) });
      this.paintPreview();
      return;
    }
    if (accept) this.apply(card, [id]);
    else {
      card.state.set(id, "rejected");
      this.cards.delete(id);
      view.dispatch({ effects: dropProposals.of([id]) });
      this.drawCard(card);
      this.paintPreview();
    }
  }

  private actAll(card: Card, accept: boolean) {
    const ids = card.ids.filter((id) => card.state.get(id) === "pending");
    if (!ids.length) return;
    if (accept) { this.apply(card, ids); return; }
    for (const id of ids) { card.state.set(id, "rejected"); this.cards.delete(id); }
    this.hooks.view().dispatch({ effects: dropProposals.of(ids) });
    this.drawCard(card);
    this.paintPreview();
  }

  /** Put these suggestions in, as one transaction. */
  private apply(card: Card, ids: number[]) {
    const view = this.hooks.view();
    const live = new Map(proposals(view.state).map((p) => [p.id, p]));
    const changes: { from: number; to: number; insert: string }[] = [];
    let stale = 0;
    for (const id of ids) {
      const p = live.get(id);
      this.cards.delete(id);
      // What was reviewed, at the place it was reviewed for.
      if (!p || view.state.sliceDoc(p.from, p.to) !== p.original) { card.state.set(id, "stale"); stale++; continue; }
      // Marked first: `changed` must not take this edit for the user's.
      card.state.set(id, "accepted");
      changes.push({ from: p.from, to: p.to, insert: p.insert });
    }
    const wasSel = this.sel?.kind === "editor" && card.single && changes.length === 1
      && this.sel.target.from === changes[0].from && this.sel.target.to === changes[0].to;
    view.dispatch({ changes, effects: dropProposals.of(ids), userEvent: "input.assist" });
    if (wasSel) {
      // The new text is the selection now; a follow-up ("shorter") starts from it.
      const c = changes[0];
      this.sel = { kind: "editor", target: { from: c.from, to: c.from + c.insert.length, original: c.insert } };
      this.drawContext();
    }
    this.drawCard(card, stale ? `${stale === 1 ? "1 change was" : `${stale} changes were`} not applied: that text was edited meanwhile.` : undefined);
    this.paintPreview();
    if (changes.length) {
      const n = changes.length;
      this.hooks.toast(`Applied${n > 1 ? ` ${n} changes` : ""}. Ctrl+Z undoes ${n === 1 ? "it" : "them"}.`);
    }
  }

  /** Suggestions whose text was edited are gone from the editor: say so in their cards. */
  private checkCards() {
    const alive = new Set(proposals(this.hooks.view().state).map((p) => p.id));
    const touched = new Set<Card>();
    for (const [id, card] of this.cards) {
      if (alive.has(id) || card.state.get(id) !== "pending") continue;
      card.state.set(id, "stale");
      this.cards.delete(id);
      touched.add(card);
    }
    for (const card of touched) this.drawCard(card);
    if (touched.size) this.paintPreview();
  }

  private visibleInDoc(pos: number): boolean {
    if (!this.hooks.editorShown()) return false;
    const vp = this.hooks.view().viewport;
    return !!vp && pos >= vp.from && pos <= vp.to;
  }

  /** Scroll the suggestion into view, in the editor and the preview. */
  private reveal(id: number) {
    const p = proposals(this.hooks.view().state).find((x) => x.id === id);
    if (!p) return;
    if (this.hooks.editorShown()) this.hooks.view().dispatch({ effects: EditorView.scrollIntoView(p.from, { y: "center" }) });
    if (this.hooks.previewShown()) {
      this.hooks.preview.querySelector<HTMLElement>(`.as-pv[data-id="${id}"]`)?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }
  }

  /**
   * Show the suggestions in the preview too, each after the block it is in.
   * The preview is drawn again after every edit, so this runs after each draw.
   */
  paintPreview() {
    const root = this.hooks.preview;
    root.querySelectorAll(".as-pv").forEach((b) => b.remove());
    if (!this.hooks.previewShown()) return;
    const state = this.hooks.view().state;
    const items = proposals(state).filter((p) => this.cards.has(p.id));
    if (!items.length) return;
    const blocks = [...root.querySelectorAll<HTMLElement>("[data-line]")];
    for (const p of items) {
      const line = state.doc.lineAt(Math.min(p.from, state.doc.length)).number - 1;
      // The innermost block starting at or before the line: later in document order wins a tie.
      let at: HTMLElement | null = null;
      let best = -1;
      for (const b of blocks) {
        const l = Number(b.dataset.line);
        if (l <= line && l >= best) { best = l; at = b; }
      }
      const box = h("div", "as-pv");
      box.dataset.id = String(p.id);
      box.contentEditable = "false";
      if (p.original) box.append(h("div", "as-pv-del", p.original.trim()));
      if (p.insert) {
        // Drawn as the preview draws text, through the same filter as answers.
        const ins = h("div", "as-pv-ins");
        // In a text file the preview shows characters, and so does the
        // suggestion: `*x*` must look like what Accept will put there.
        if (this.hooks.kind?.() === "text") { ins.classList.add("plain"); ins.textContent = p.insert.trim(); }
        else ins.innerHTML = sanitizeAnswer(render(p.insert.trim()));
        box.append(ins);
      }
      box.append(proposalButtons(p.id, "as-pv-acts"));
      if (!at) root.prepend(box);
      else if (at.closest("table")) at.closest("table")!.after(box);
      else if (at.tagName === "LI" || at.tagName === "BLOCKQUOTE") at.append(box);
      // A plain-text line: after its line break, so the box does not leave
      // that break as a blank line under it.
      else if (at.classList.contains("ln") && at.nextSibling?.nodeType === Node.TEXT_NODE) at.nextSibling.after(box);
      else at.after(box);
    }
  }

  // ---------------------------------------------------------------- editing the document

  private async editDocument() {
    if (!this.hooks.enabled()) { this.close(); return; }
    if (this.live) { this.setNote("Wait for this answer, or press Stop."); return; }
    const ctx = this.context();
    if (!ctx) return;
    const instruction = this.input.value.trim();
    if (!instruction) {
      this.input.focus();
      this.setNote("Say how to change the document first.");
      return;
    }
    const base = this.hooks.view().state.doc.toString();
    if (base.length > MAX_DOCUMENT) {
      this.setNote(`The document is ${base.length.toLocaleString()} characters; Document edits send at most ${MAX_DOCUMENT.toLocaleString()}.`);
      return;
    }
    this.setNote("");
    this.closeSlash();
    const chat = this.chat;
    const req = buildDocumentEdit(ctx, instruction, chat.turns);
    this.input.value = "";
    const { msg, body } = this.addExchange(chat, instruction, ctx.selection);
    chat.turns.push(this.youTurn(`${instruction}\n[Asked as an edit to the whole document.]`, ctx.selection));
    const id = ++this.run;
    const live: Live = {
      id, chat, body, msg, mode: "document", action: "document", answer: "", target: null, offer: false,
      base, since: ChangeSet.empty(base.length).desc,
    };
    this.live = live;
    this.busy(true);
    body.replaceChildren(h("div", "as-wait", "Asking Claude to edit the document…"));

    const got = await this.stream(live, (on) => api.claudeEdit(id, req.system, req.prompt, base, (e) => on(e), `${ACTION_LABEL.document} · ${ctx.title}`, ctx.kind !== "text"));
    if (!got) return;
    const result = got.result;
    if (result === null) { this.fail(live, "Claude Code did not finish the edit."); return; }
    body.innerHTML = sanitizeAnswer(render(live.answer));
    msg.dataset.md = live.answer;
    const hunks = lineHunks(base, result);
    const turn: Turn = { role: "claude", text: live.answer };
    chat.turns.push(turn);
    const entry = { action: "document", selection: ctx.selection, question: instruction, answer: live.answer };
    if (!hunks.length) {
      body.append(h("div", "as-hint", "Claude made no changes to the document."));
      turn.text += "\n[Made no changes to the document.]";
      this.record({ ...entry, outcome: "no changes" });
      return;
    }
    turn.text += `\n[Proposed ${hunks.length} ${hunks.length === 1 ? "change" : "changes"} to the document, shown to the person to accept or reject.]`;
    // Edits made while Claude worked are kept: the hunks are mapped through
    // them, and one whose text was edited is left out.
    const since = live.since!;
    const view = this.hooks.view();
    if (since.newLength !== view.state.doc.length) {
      body.append(h("div", "as-hint", "The document changed in a way these changes cannot follow, so they are not offered."));
      this.record({ ...entry, outcome: "not applied" });
      return;
    }
    const items: Omit<Proposal, "id">[] = [];
    let skipped = 0;
    for (const hk of hunks) {
      if (since.touchesRange(hk.from, hk.to)) { skipped++; continue; }
      const from = since.mapPos(hk.from, -1);
      const to = hk.to === hk.from ? from : since.mapPos(hk.to, 1);
      items.push({ from, to, original: view.state.sliceDoc(from, to), insert: hk.insert });
    }
    const n = hunks.length;
    const historyId = this.record({ ...entry, outcome: n === 1 ? "1 change suggested" : `${n} changes suggested` });
    if (skipped) body.append(h("div", "as-hint", `${skipped === 1 ? "1 change was" : `${skipped} changes were`} left out: that text was edited while Claude worked.`));
    if (!items.length) { this.settleHistory(historyId, "none applied"); return; }
    this.propose(live, items, turn, historyId, false);
  }

  private setNote(text: string) {
    this.note.textContent = text;
    this.note.hidden = !text;
  }

  // ---------------------------------------------------------------- history

  /** Keep a finished request; returns its id. Saved to disk only when Settings says so. */
  private record(e: Omit<HistoryEntry, "id" | "time" | "doc">): string {
    const time = Date.now();
    const entry: HistoryEntry = { id: `${time.toString(36)}-${Math.random().toString(36).slice(2, 8)}`, time, doc: this.hooks.title(), ...e };
    this.session.unshift(entry);
    this.session.length = Math.min(this.session.length, HISTORY_MAX);
    if (this.hooks.saveHistory()) {
      void api.historyAdd(entry).catch((err) => this.hooks.toast(`The history could not be saved: ${String(err)}`));
    }
    return entry.id;
  }

  /** What became of a suggestion; recorded once. */
  private settleHistory(id: string, outcome: string) {
    const e = this.session.find((x) => x.id === id);
    if (e) e.outcome = outcome;
    if (this.hooks.saveHistory()) void api.historyOutcome(id, outcome).catch(() => {});
  }

  private buildHistory() {
    const back = h("button", "", "Back");
    back.onclick = () => this.hideHistory();
    this.histSearch.type = "search";
    this.histSearch.placeholder = "Search";
    this.histSearch.spellcheck = false;
    this.histSearch.oninput = () => this.drawHistory();
    this.histClear.onclick = () => void this.clearHistory();
    const top = h("div", "as-row");
    top.append(back, this.histSearch, this.histClear);
    this.hist.append(top, this.histWhere, this.histList);
    this.hist.hidden = true;
    this.hist.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
      if (!a) return;
      e.preventDefault();
      this.hooks.openLink(a.getAttribute("href") ?? "");
    });
  }

  get historyOpen() { return !this.hist.hidden; }

  /** Show earlier requests: this run's, and the saved ones when saving is on. */
  async showHistory() {
    const n = ++this.histRun;
    this.main.hidden = true;
    this.hist.hidden = false;
    this.chatsMenu.hidden = true;
    this.histBtn.classList.add("on");
    this.resetClear();
    const saving = this.hooks.saveHistory();
    this.histWhere.textContent = saving
      ? "Saved in assist-history.json in mk's settings folder, the last 100."
      : "Kept until mk closes. To keep them longer, turn on Settings → Claude → Keep a history.";
    this.histShown = this.session.slice();
    this.drawHistory();
    if (!saving) return;
    const saved = await api.historyGet().catch((err) => { this.hooks.toast(`The saved history could not be read: ${String(err)}`); return []; });
    if (n !== this.histRun || this.hist.hidden) return;
    this.histShown = mergeHistory(this.session, saved);
    this.drawHistory();
  }

  hideHistory() {
    this.histRun++;
    this.hist.hidden = true;
    this.main.hidden = false;
    this.histBtn.classList.remove("on");
  }

  private drawHistory() {
    const shown = this.histShown.filter((e) => historyMatches(e, this.histSearch.value));
    this.histClear.disabled = !this.histShown.length;
    if (!shown.length) {
      this.histList.replaceChildren(h("div", "as-hint", this.histShown.length ? "Nothing matches." : "Nothing asked yet."));
      return;
    }
    this.histList.replaceChildren(...shown.map((e) => this.historyItem(e)));
  }

  private historyItem(e: HistoryEntry): HTMLElement {
    const item = h("details", "as-hitem");
    const head = h("summary");
    const when = new Date(e.time);
    const label = ACTION_LABEL[e.action] ?? e.action;
    const about = e.question || e.selection || "the whole document";
    head.append(
      h("span", "as-hmeta", `${when.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${when.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} · ${label}${e.doc ? ` · ${e.doc}` : ""}`),
      h("span", "as-hwhat", about.length > 120 ? `${about.slice(0, 120)}…` : about),
    );
    item.append(head);
    // Built when opened: a long list of rendered answers costs nothing until looked at.
    item.addEventListener("toggle", () => {
      if (!item.open || item.childElementCount > 1) return;
      const body = h("div", "as-hbody");
      if (e.selection) body.append(h("div", "as-label", "Selected"), h("div", "as-quote", e.selection));
      if (e.question) body.append(h("div", "as-label", e.action === "ask" ? "Question" : "Instruction"), h("div", "as-hq", e.question));
      const isText = EDITS.has(e.action as Action);
      body.append(h("div", "as-label", isText ? "Suggested" : e.action === "document" ? "Claude said" : "Answer"));
      if (isText) body.append(h("div", "as-new", e.answer));
      else {
        const out = h("div", "as-out");
        out.innerHTML = sanitizeAnswer(render(splitReplacement(e.answer).note || e.answer));
        body.append(out);
      }
      if (e.outcome) body.append(h("div", "as-hint", e.outcome[0].toUpperCase() + e.outcome.slice(1) + "."));
      const copy = h("button", "", "Copy");
      copy.onclick = () => void navigator.clipboard.writeText(e.answer).then(() => this.hooks.toast("Copied"));
      const reuse = h("button", "", "Ask again");
      reuse.title = "Put the question back in the box";
      reuse.disabled = !e.question;
      reuse.onclick = () => { this.hideHistory(); this.input.value = e.question; this.input.focus(); };
      const row = h("div", "as-row");
      row.append(copy, reuse);
      body.append(row);
      item.append(body);
    });
    return item;
  }

  private resetClear() {
    this.histClear.textContent = "Clear";
    this.histClear.classList.remove("danger");
  }

  /** Two clicks: the first asks, the second forgets this run's history and removes the saved file. */
  private async clearHistory() {
    if (this.histClear.textContent === "Clear") {
      this.histClear.textContent = "Clear all?";
      this.histClear.classList.add("danger");
      return;
    }
    this.resetClear();
    this.session = [];
    this.histShown = [];
    for (const card of this.cards.values()) card.historyId = null;
    this.drawHistory();
    await api.historyClear().then(() => this.hooks.toast("History cleared"))
      .catch((err) => this.hooks.toast(`The saved history could not be removed: ${String(err)}`));
  }

  // ---------------------------------------------------------------- the account

  /** Check who is signed in and show it; resolves with what this check found. */
  private async checkAccount(): Promise<ClaudeStatus | null> {
    const n = ++this.statusRun;
    if (!this.status) {
      this.account.textContent = "…";
      const s = await api.claudeStatus().catch((e): ClaudeStatus => ({
        program: null, problem: String(e), loggedIn: false, authMethod: null, email: null, configDir: null, apiProvider: null,
      }));
      // An older check finishing late must not overwrite a newer one, but its
      // caller still gets the answer it asked for.
      if (n !== this.statusRun) return s;
      this.status = s;
    }
    this.showAccount();
    const s = this.status;
    if (this.signingNow) return s;
    if (s.problem) {
      this.acct.replaceChildren(h("div", "as-error", s.problem), h("div", "as-hint",
        "Install Claude Code and check that `claude` runs in a terminal, or give its path in Settings → Claude."));
    } else if (!s.loggedIn) {
      this.showSignedOut();
    } else {
      this.acct.replaceChildren();
    }
    return s;
  }

  private showSignedOut() {
    this.acct.replaceChildren(
      h("div", "as-hint", "Claude Code is not signed in. mk does not read Claude Code's settings files, "
        + "so an API key or provider set only there is not used."),
      this.signInButton());
  }

  private showAccount() {
    const s = this.status;
    const who = s?.email ?? (s?.authMethod && s.authMethod !== "claude.ai" ? s.authMethod : "signed in");
    const where = s?.apiProvider && s.apiProvider !== "firstParty" ? ` · ${s.apiProvider}` : "";
    const label = !s ? "" : s.problem ? "not available" : !s.loggedIn ? "not signed in" : who + where;
    this.account.textContent = label;
    this.account.title = s ? [s.program, s.configDir && `Account folder: ${s.configDir}`, s.authMethod && `Signed in with: ${s.authMethod}`,
      s.apiProvider && `Requests go to: ${s.apiProvider}`].filter(Boolean).join("\n") : "";
    this.account.classList.toggle("off", !s || !!s.problem || !s.loggedIn);
  }

  private signInButton() {
    const b = h("button", "primary", "Sign in…");
    b.onclick = () => void this.signIn();
    return b;
  }

  private cancelSignIn() {
    if (!this.signingNow) return;
    this.signing++;
    this.signingNow = false;
    void api.claudeLoginCancel().catch(() => {});
    this.acct.replaceChildren();
  }

  /**
   * `claude auth login`, drawn as a card: the CLI opens the browser, the user
   * approves there and pastes back the code it shows.
   */
  private async signIn() {
    const n = ++this.signing;
    this.signingNow = true;
    const current = () => n === this.signing;
    const card = h("div", "as-signin");
    const why = h("div", "as-hint", "A browser should open. Approve the sign-in there, then paste the code it gives you.");
    const url = h("code", "as-url");
    url.hidden = true;
    const code = h("input", "as-code");
    code.placeholder = "Paste the code here";
    code.spellcheck = false;
    const send = h("button", "primary", "Sign in");
    const cancel = h("button", "", "Cancel");
    const said = h("div", "as-hint");
    const row = h("div", "as-row");
    row.append(code, send, cancel);
    card.append(why, url, row, said);
    this.acct.replaceChildren(card);

    send.onclick = () => {
      const v = code.value.trim();
      if (!v) return;
      send.disabled = true;
      said.textContent = "Checking the code…";
      void api.claudeLoginCode(v).catch((e) => { if (current()) { said.textContent = String(e); send.disabled = false; } });
    };
    code.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); send.click(); } };
    cancel.onclick = () => void api.claudeLoginCancel();

    let ok = false;
    let error: string | null = null;
    try {
      ok = await api.claudeLogin((chunk) => {
        if (!current()) return;
        // Shown to copy, not as a link: the browser was opened by the CLI,
        // and this is for when it was not.
        const found = /https:\/\/\S+/.exec(chunk);
        if (found && url.hidden) { url.textContent = found[0]; url.hidden = false; }
        if (/invalid|expired|failed|error/i.test(chunk)) { said.textContent = chunk.trim(); send.disabled = false; }
      });
    } catch (e) {
      error = String(e);
    }
    // Superseded or closed while it ran: its outcome belongs to no card.
    if (!current()) return;
    this.signingNow = false;
    if (error !== null) {
      this.acct.replaceChildren(h("div", "as-hint", error === "cancelled" ? "Sign-in cancelled." : error), this.signInButton());
      return;
    }
    this.status = null;
    const now = await this.checkAccount();
    if (!current()) return;
    if (ok && now?.loggedIn) this.acct.replaceChildren(h("div", "as-hint", `Signed in${now.email ? ` as ${now.email}` : ""}.`));
    else if (!now?.problem) this.acct.replaceChildren(h("div", "as-error", "The sign-in did not complete."), this.signInButton());
  }
}
