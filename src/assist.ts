// The Claude panel: ask about the selection, or have it rewritten.
//
// Claude Code does the work (`claude.rs`); this decides what is asked and
// keeps the answer honest about where it applies. An edit is never written on
// its own. It is shown, and applied only on Accept, as one ordinary
// transaction, so Ctrl+Z takes it back and Harper checks it like any typing.
// The text it replaces is followed through edits made while the answer was
// coming; if that text itself was touched, the suggestion is about words that
// no longer exist and can no longer be applied.
//
// Every asynchronous answer (a streamed request, a repaint, an account check,
// a sign-in) is numbered, and one that is no longer the newest of its kind is
// dropped rather than drawn: the panel shows one request's outcome at a time.

import type { ChangeDesc } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import DOMPurify from "dompurify";
import { api, type ClaudeEvent, type ClaudeStatus } from "./api";
import {
  buildRequest, cleanReplacement, contextFor, EDITS, MAX_CONTEXT, type Action, type Context,
} from "./assist-text";
import { render } from "./markdown";

export interface AssistHooks {
  /** The main editor, which holds the document. */
  view(): EditorView;
  /** The document's name, for the prompt. */
  title(): string;
  preview: HTMLElement;
  previewShown(): boolean;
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
}

interface Target {
  from: number;
  to: number;
  /** The text being replaced, checked again before an edit is applied. */
  original: string;
}

const QUICK: [Action, string, string][] = [
  ["explain", "Explain", "What does this mean here?"],
  ["define", "Define", "The sense of this word or phrase here"],
  ["clearer", "Clearer", "Rewrite it to read more clearly"],
  ["shorter", "Shorter", "Rewrite it shorter"],
  ["formal", "Formal", "Rewrite it more formally"],
  ["fix", "Fix", "Fix spelling, grammar and punctuation"],
];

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

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

export class Assist {
  private status: ClaudeStatus | null = null;
  private statusRun = 0;
  private ctx: Context | null = null;
  /** Where the selection is in the source; null when it could not be found (ask only). */
  private target: Target | null = null;
  /** Request ids, from a random start: a reloaded page must not reuse an id the Rust side still knows. */
  private run = Math.floor(Math.random() * 0x3fff_ffff);
  private running: number | null = null;
  private answer = "";
  /** The finished, cleaned rewrite: what Accept inserts. Null until the answer is complete. */
  private suggestion: string | null = null;
  private paint = 0;
  /** The sign-in in progress, if any; a newer one makes an older one's outcome stale. */
  private signing = 0;
  private signingNow = false;

  private account = h("span", "as-account");
  private quote = h("div", "as-quote");
  private chips = h("div", "as-chips");
  private input = h("textarea", "as-input");
  private askBtn = h("button", "primary", "Ask");
  private editBtn = h("button", "", "Edit");
  private stopBtn = h("button", "", "Stop");
  /** The account's state and the sign-in card: kept apart from answers, so clearing one never loses the other. */
  private acct = h("div", "as-acct");
  private out = h("div", "as-out");
  private proposal = h("div", "as-proposal");
  private proposed = h("div", "as-new");
  private acceptBtn = h("button", "primary", "Accept");
  private note = h("div", "as-note");

  constructor(private el: HTMLElement, private hooks: AssistHooks) {
    const close = h("button", "icon small", "✕");
    close.dataset.tip = "Close (Esc)";
    close.onclick = () => this.close();
    const head = h("header");
    head.append(h("span", "as-title", "Claude"), this.account, close);

    for (const [action, label, tip] of QUICK) {
      const b = h("button", "chip", label);
      b.dataset.action = action;
      b.title = tip;
      b.onclick = () => void this.send(action);
      this.chips.append(b);
    }

    this.input.rows = 2;
    this.input.placeholder = "Ask about it, or say how to change it…";
    this.input.spellcheck = false;
    this.input.onkeydown = (e) => {
      if (e.key !== "Enter" || e.shiftKey) return;
      e.preventDefault();
      // Enter asks; Ctrl+Enter edits.
      void this.send(e.ctrlKey || e.metaKey ? "edit" : "ask");
    };
    this.askBtn.onclick = () => void this.send("ask");
    this.editBtn.onclick = () => void this.send("edit");
    this.editBtn.title = "Rewrite the selection as you describe (Ctrl+Enter)";
    this.stopBtn.onclick = () => this.stop(true);
    this.stopBtn.hidden = true;
    const row = h("div", "as-row");
    row.append(this.askBtn, this.editBtn, this.stopBtn);

    this.out.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
      if (!a) return;
      e.preventDefault();
      this.hooks.openLink(a.getAttribute("href") ?? "");
    });

    const discard = h("button", "", "Discard");
    discard.onclick = () => this.clearProposal();
    const copy = h("button", "", "Copy");
    copy.onclick = () => {
      if (this.suggestion === null) return;
      void navigator.clipboard.writeText(this.suggestion).then(() => this.hooks.toast("Copied"));
    };
    this.acceptBtn.onclick = () => this.accept();
    const acts = h("div", "as-row");
    acts.append(this.acceptBtn, discard, copy);
    this.proposal.append(h("div", "as-label", "Suggested"), this.proposed, acts);
    this.proposal.hidden = true;

    const foot = h("div", "as-foot",
      "Sends the selection and the document around it to Anthropic through Claude Code. Nothing is changed until you accept it.");
    el.replaceChildren(head, this.acct, this.quote, this.chips, this.input, row, this.note, this.out, this.proposal, foot);
  }

  get isOpen() { return !this.el.hidden; }

  /** Ctrl+J: take what is selected now and open the panel on it. */
  async open() {
    // Where the user is now, before a turn-on question takes the window's focus.
    const inEditor = this.editorFocused();
    if (!this.hooks.enabled() && !(await this.hooks.askToEnable())) return;
    this.capture(inEditor);
    this.el.hidden = false;
    this.hooks.shown(true);
    this.input.focus();
    // Asked again each time: a sign-in or sign-out in a terminal is not
    // something mk hears about otherwise.
    if (!this.signingNow) this.status = null;
    void this.checkAccount();
  }

  /** Close the panel, stopping whatever it was doing, a sign-in included. */
  close() {
    this.stop();
    this.cancelSignIn();
    this.el.hidden = true;
    this.hooks.shown(false);
    this.hooks.view().focus();
  }

  /** The editor changed: follow the text an edit would replace, or let it go. */
  changed(changes: ChangeDesc) {
    const t = this.target;
    if (!t || changes.empty) return;
    if (changes.touchesRange(t.from, t.to)) {
      this.target = null;
      this.acceptBtn.disabled = true;
      if (!this.proposal.hidden) this.setNote("The selected text was edited since, so this can no longer be put in its place.");
      return;
    }
    t.from = changes.mapPos(t.from, 1);
    t.to = changes.mapPos(t.to, -1);
  }

  /** Another tab is showing: what was selected belongs to the one that left. */
  docSwitched() {
    if (!this.isOpen) return;
    this.stop();
    this.target = null;
    this.ctx = null;
    this.clearProposal();
    this.out.replaceChildren();
    this.setNote("");
    this.quote.textContent = "Select some text and press Ctrl+J.";
    this.setActions(false, false);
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
    // A new selection: whatever was being asked about the old one is moot.
    this.stop();
    const view = this.hooks.view();
    const src = view.state.doc.toString();
    const title = this.hooks.title();
    const sel = window.getSelection();
    const inPreview = this.hooks.previewShown() && !inEditor && sel && !sel.isCollapsed
      && this.hooks.preview.contains(sel.anchorNode);

    let range: { from: number; to: number } | null = null;
    let text = "";
    /** For a preview selection: where its block starts in the source, to centre the context on. */
    let near: number | null = null;
    if (inPreview) {
      // Asked about, never rewritten: what the preview shows cannot be traced
      // back to one exact place in the Markdown (marks, link targets, escapes,
      // entities and line breaks all differ), and an edit must not guess.
      text = sel!.toString();
      const start = sel!.getRangeAt(0).startContainer;
      const el = start instanceof Element ? start : start.parentElement;
      const line = Number(el?.closest<HTMLElement>("[data-line]")?.dataset.line);
      if (Number.isInteger(line) && line >= 0 && line < view.state.doc.lines) near = view.state.doc.line(line + 1).from;
    } else if (inEditor) {
      // Only a selection or cursor the user is in now. An old selection in an
      // editor that has lost focus (or is hidden, in preview-only view) is not
      // what they are looking at, and must not become something to rewrite.
      const main = view.state.selection.main;
      range = main.empty ? view.state.wordAt(main.head) : { from: main.from, to: main.to };
      text = range ? src.slice(range.from, range.to) : "";
    }

    this.clearProposal();
    this.out.replaceChildren();
    if (text.length > MAX_CONTEXT) {
      this.ctx = null;
      this.target = null;
      this.quote.textContent = `${text.slice(0, 280)}…`;
      this.quote.classList.remove("whole");
      this.setActions(false, false);
      this.setNote(`The selection is ${text.length.toLocaleString()} characters; at most ${MAX_CONTEXT.toLocaleString()} can be sent. Select less.`);
      return;
    }

    if (range) {
      this.ctx = contextFor(src, range.from, range.to, title);
      this.target = { from: range.from, to: range.to, original: text };
    } else {
      // From the preview, or nothing selected: asked about with the document
      // around where it was selected (its block) for context, but there is no
      // certain place in the source to put an edit.
      const base = near === null ? { ...contextFor(src, 0, 0, title), heading: null } : contextFor(src, near, near, title);
      this.ctx = { ...base, selection: text.trim() };
      this.target = null;
    }

    const shown = this.ctx.selection;
    this.quote.textContent = shown ? (shown.length > 280 ? `${shown.slice(0, 280)}…` : shown) : "The whole document";
    this.quote.classList.toggle("whole", !shown);
    this.setActions(true, !!this.target && shown !== "");
    this.setNote(shown && !this.target
      ? "Selected in the preview, so it can be asked about but not rewritten. To rewrite it, select it in the editor."
      : "");
  }

  /** Which actions can be used: asking at all, and editing. */
  private setActions(ask: boolean, edit: boolean) {
    const selected = !!this.ctx?.selection;
    this.askBtn.disabled = !ask;
    this.editBtn.disabled = !edit;
    for (const b of this.chips.querySelectorAll<HTMLButtonElement>("button")) {
      const isEdit = !["explain", "define"].includes(b.dataset.action ?? "");
      b.disabled = !ask || !selected || (isEdit && !edit);
    }
  }

  // ---------------------------------------------------------------- asking

  private async send(action: Action) {
    // Turned off since the panel opened: nothing more is sent.
    if (!this.hooks.enabled()) { this.close(); return; }
    if (!this.ctx) return;
    // A rewrite needs a place to go; a preview selection has none (Ctrl+Enter
    // reaches here even though Edit is disabled).
    if (EDITS.has(action) && !this.target) {
      this.setNote(this.ctx.selection
        ? "Selected in the preview, so it can be asked about but not rewritten. To rewrite it, select it in the editor."
        : "Select the text to rewrite in the editor first.");
      return;
    }
    const instruction = this.input.value.trim();
    if ((action === "ask" || action === "edit") && !instruction && this.ctx.selection) {
      this.input.focus();
      this.setNote(action === "ask" ? "Type a question first." : "Say how to change it first.");
      return;
    }
    this.stop();
    const req = buildRequest(action, this.ctx, instruction);
    const id = ++this.run;
    this.running = id;
    this.answer = "";
    this.clearProposal();
    this.out.replaceChildren(h("div", "as-wait", "Asking Claude…"));
    this.setNote("");
    this.busy(true);
    if (req.edit) {
      this.proposal.hidden = false;
      this.acceptBtn.disabled = true;
    }

    const got: { failed: { code: string; message: string } | null; final: string } = { failed: null, final: "" };
    const onEvent = (e: ClaudeEvent) => {
      if (this.running !== id) return;
      if (e.kind === "text") { this.answer += e.text; this.schedulePaint(id, req.edit); }
      else if (e.kind === "failed") got.failed = { code: e.code, message: e.message };
      else if (!e.isError) got.final = e.result;
      else got.failed ??= { code: "error", message: e.result };
    };
    try {
      await api.claudeAsk(id, req.system, req.prompt, onEvent);
    } catch (err) {
      if (this.running !== id) return;
      this.endRun();
      this.fail(String(err));
      return;
    }
    if (this.running !== id) return;
    this.endRun();
    if (got.failed) { this.failed(got.failed); return; }
    if (!this.answer && got.final) this.answer = got.final;
    if (this.status && !this.status.loggedIn) { this.status = null; void this.checkAccount(); }
    if (req.edit) this.finishEdit();
    else this.paintNow(false);
  }

  /** The current request is over: no more paints for it. */
  private endRun() {
    this.running = null;
    if (this.paint) { cancelAnimationFrame(this.paint); this.paint = 0; }
    this.busy(false);
  }

  /** Stop the current request. `byUser` leaves a word that it was stopped. */
  private stop(byUser = false) {
    if (this.running === null) return;
    void api.claudeCancel(this.running).catch(() => {});
    this.endRun();
    if (byUser) {
      this.clearProposal();
      if (!this.answer) this.out.replaceChildren();
      this.setNote("Stopped.");
    }
  }

  private busy(on: boolean) {
    this.stopBtn.hidden = !on;
    this.askBtn.hidden = on;
    this.editBtn.hidden = on;
    for (const b of this.chips.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("dim", on);
  }

  private schedulePaint(id: number, edit: boolean) {
    if (this.paint) return;
    this.paint = requestAnimationFrame(() => {
      this.paint = 0;
      // A frame that outlived its request draws nothing.
      if (this.running === id) this.paintNow(edit);
    });
  }

  private paintNow(edit: boolean) {
    if (edit) {
      this.out.replaceChildren();
      this.proposed.textContent = this.answer;
      return;
    }
    this.out.innerHTML = sanitizeAnswer(render(this.answer));
  }

  private finishEdit() {
    const text = cleanReplacement(this.answer, this.target?.original ?? this.ctx?.selection ?? "");
    this.out.replaceChildren();
    this.suggestion = text;
    this.proposed.textContent = text;
    this.proposal.hidden = false;
    const same = text === this.target?.original;
    this.acceptBtn.disabled = !this.target || !text.trim() || same;
    if (same) this.setNote("Claude suggests leaving it as it is.");
    else if (!this.target) this.setNote("The selected text was edited since, so this can no longer be put in its place.");
  }

  private accept() {
    const t = this.target;
    const view = this.hooks.view();
    // What was reviewed, not whatever the box happens to show.
    const insert = this.suggestion;
    if (insert === null || !t || view.state.sliceDoc(t.from, t.to) !== t.original) {
      this.acceptBtn.disabled = true;
      this.setNote("The selected text has changed, so this was not applied.");
      return;
    }
    // Let go of the target first: this edit is about to touch it, and `changed`
    // would otherwise take its own edit for someone else's.
    this.target = null;
    this.clearProposal();
    this.setNote("");
    view.dispatch({
      changes: { from: t.from, to: t.to, insert },
      selection: { anchor: t.from, head: t.from + insert.length },
      userEvent: "input.assist",
      scrollIntoView: true,
    });
    // The new text is the selection now; another edit starts from it.
    this.target = { from: t.from, to: t.from + insert.length, original: insert };
    if (this.ctx) this.ctx = contextFor(view.state.doc.toString(), t.from, t.from + insert.length, this.hooks.title());
    this.quote.textContent = insert.length > 280 ? `${insert.slice(0, 280)}…` : insert;
    this.hooks.toast("Applied. Ctrl+Z undoes it.");
  }

  private clearProposal() {
    this.suggestion = null;
    this.proposal.hidden = true;
    this.proposed.textContent = "";
  }

  private setNote(text: string) {
    this.note.textContent = text;
    this.note.hidden = !text;
  }

  private fail(msg: string) {
    this.clearProposal();
    this.out.replaceChildren(h("div", "as-error", msg));
  }

  private failed(f: { code: string; message: string }) {
    if (f.code === "authentication_failed") {
      this.clearProposal();
      this.out.replaceChildren();
      this.status = this.status ? { ...this.status, loggedIn: false } : null;
      this.showAccount();
      if (!this.signingNow) this.showSignedOut();
      return;
    }
    this.fail(f.message || `Claude Code could not answer (${f.code}).`);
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
