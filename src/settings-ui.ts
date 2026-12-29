// The settings dialog. It edits a copy and hands every change straight back
// through `onChange`, so there is no Apply button and nothing to lose by
// closing it.

import DOMPurify from "dompurify";
import markdownit from "markdown-it";
import { api, DIALECTS, type Rule, type Settings, type SpeechInfo } from "./api";
import { ruleLabel } from "./grammar";
import { parseVoice, voiceSetting } from "./speech-engine";

const inline = markdownit({ html: false, linkify: false });
const SPEEDS = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids);
  return el;
}

export interface SettingsHooks {
  current(): Settings;
  onChange(s: Settings): void;
  /** After the dictionary or rules change, so the document is re-checked. */
  relint(): void;
  ignoredCount(): number;
  clearIgnored(): void;
  /** Delete the saved conversations, and the open panel's copies, so nothing writes them back. */
  clearChats(): Promise<void>;
  speech: {
    /** The voices to offer, as select options. */
    choices(): Promise<{ value: string; label: string }[]>;
    info(): Promise<SpeechInfo>;
    /** Say a line in the chosen voice. */
    sample(): void;
    /** Drop what is known about the engines, so the next ask looks again. */
    forget(): void;
  };
}

/** In the model menu but never a model: shows a box to type one in. */
const OTHER_MODEL = "(other)";

/**
 * Models offered for Claude Code's `--model`. The "latest" aliases follow new
 * releases by themselves; the versions are what Claude Code 2.1 and the API
 * listed in December 2026, and anything newer can be typed in. Whether a model
 * can be used depends on the account's plan; Claude Code says so if not.
 */
export const CLAUDE_MODELS: [string, [string, string][]][] = [
  ["Latest of each", [
    ["fable", "Fable (most capable)"],
    ["opus", "Opus"],
    ["sonnet", "Sonnet"],
    ["haiku", "Haiku (fastest)"],
  ]],
  ["Fable", [
    ["claude-fable-5-2", "Fable 5.2"],
    ["claude-fable-5-1", "Fable 5.1"],
    ["claude-fable-5", "Fable 5"],
  ]],
  ["Opus", [
    ["claude-opus-5-5", "Opus 5.5"],
    ["claude-opus-5", "Opus 5"],
    ["claude-opus-4-8", "Opus 4.8"],
    ["claude-opus-4-7", "Opus 4.7"],
    ["claude-opus-4-6", "Opus 4.6"],
  ]],
  ["Sonnet", [
    ["claude-sonnet-5-5", "Sonnet 5.5"],
    ["claude-sonnet-5", "Sonnet 5"],
    ["claude-sonnet-4-6", "Sonnet 4.6"],
  ]],
  ["Haiku", [
    ["claude-haiku-5-5", "Haiku 5.5"],
    ["claude-haiku-4-5", "Haiku 4.5"],
  ]],
];

export class SettingsDialog {
  private rules: Rule[] = [];
  private words: string[] = [];
  private voices: { value: string; label: string }[] = [];
  private speechInfo: SpeechInfo = { engines: [] };
  private filter = "";

  constructor(private dlg: HTMLDialogElement, private hooks: SettingsHooks) {
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  }

  get open() { return this.dlg.open; }

  async show() {
    [this.rules, this.words, this.voices, this.speechInfo] = await Promise.all([
      api.rules(), api.words(), this.hooks.speech.choices(), this.hooks.speech.info(),
    ]);
    this.build();
    if (!this.dlg.open) this.dlg.showModal();
  }

  close() { this.dlg.close(); }

  private set(patch: Partial<Settings>) {
    this.hooks.onChange({ ...this.hooks.current(), ...patch });
  }

  /** A change to where an engine is: find the engines again and show what changed. */
  private setEngine(patch: Partial<Settings>) {
    this.set(patch);
    void this.refreshSpeech();
  }

  private async refreshSpeech() {
    this.hooks.speech.forget();
    [this.voices, this.speechInfo] = await Promise.all([this.hooks.speech.choices(), this.hooks.speech.info()]);
    if (this.dlg.open) this.build();
  }

  private build() {
    const s = this.hooks.current();
    const d = this.dlg;
    const scroll = d.querySelector(".settings-body")?.scrollTop ?? 0;
    d.replaceChildren();

    const close = h("button", { class: "icon", "data-tip": "Close (Esc)" }, "✕");
    close.onclick = () => d.close();
    d.append(h("header", {}, h("h2", {}, "Settings"), close));

    const body = h("div", { class: "settings-body" });
    d.append(body);

    // ---- appearance ----
    body.append(h("h3", {}, "Appearance"));
    body.append(this.select("Theme", s.theme, [["system", "Follow system"], ["dark", "Dark"], ["light", "Light"]], (v) => this.set({ theme: v as Settings["theme"] })));
    body.append(this.number("Editor font size", s.fontSize, 10, 28, (v) => this.set({ fontSize: v })));
    body.append(this.text("Editor font", s.editorFont, "Default (monospace)", (v) => this.set({ editorFont: v })));
    body.append(this.toggle("Wrap long lines", s.wrap, (v) => this.set({ wrap: v })));
    body.append(this.toggle("Line numbers", s.lineNumbers, (v) => this.set({ lineNumbers: v })));
    body.append(this.toggle("Sync preview scrolling with the editor", s.syncScroll, (v) => this.set({ syncScroll: v })));
    body.append(this.toggle("Section markers at the edge of the page", s.sectionNav, (v) => this.set({ sectionNav: v })));

    // ---- saving ----
    body.append(h("h3", {}, "Saving"));
    body.append(this.toggle("Save automatically a second after you stop typing", s.autoSave, (v) => this.set({ autoSave: v })));
    body.append(h("p", { class: "hint" }, "Untitled documents still wait for Ctrl+S. A file changed by another program is never overwritten without asking."));

    // ---- read aloud ----
    body.append(h("h3", {}, "Read aloud"));
    const asked = parseVoice(s.speechVoice);
    const chosen = asked ? voiceSetting(asked.engine, asked.voice) : "";
    const voices = this.voices.some((v) => v.value === chosen)
      ? this.voices
      : [...this.voices, { value: chosen, label: "Chosen voice (not available)" }];
    body.append(this.select("Voice", chosen, voices.map((v) => [v.value, v.label]), (v) => this.set({ speechVoice: v })));
    body.append(this.select("Speed", String(s.speechRate || 1), SPEEDS.map((r) => [String(r), `${r}×`]), (v) => this.set({ speechRate: Number(v) })));
    body.append(this.toggle("Skip code blocks", s.speechSkipCode, (v) => this.set({ speechSkipCode: v })));
    const hear = h("button", {}, "Hear the voice");
    hear.onclick = () => this.hooks.speech.sample();
    const recheck = h("button", {}, "Look for engines again");
    recheck.onclick = () => void this.refreshSpeech();
    body.append(h("div", { class: "row" }, hear, recheck));

    // One line per engine: what it has, or why it cannot be used.
    const engines = h("ul", { class: "hint engines" });
    for (const e of this.speechInfo.engines) {
      const state = e.problem ?? `${e.voices.length} voice${e.voices.length === 1 ? "" : "s"}`;
      engines.append(h("li", { title: e.program ?? "" }, h("strong", {}, e.name), ` · ${state}`));
    }
    body.append(engines);
    const engine = (id: string) => this.speechInfo.engines.find((e) => e.id === id);
    const found = (id: string, otherwise: string) => {
      const e = engine(id);
      return e?.program ? `Found: ${e.program}` : otherwise;
    };
    body.append(this.text("piper program", s.speechPiper, found("piper", "Not found; give its path"), (v) => this.setEngine({ speechPiper: v.trim() })));
    body.append(this.text("Kokoro Python", s.speechKokoroPython, found("kokoro", "kokoro/.venv in the settings folder"), (v) => this.setEngine({ speechKokoroPython: v.trim() })));
    body.append(this.text("Kokoro model", s.speechKokoroModel, "kokoro/ in the settings folder", (v) => this.setEngine({ speechKokoroModel: v.trim() })));
    body.append(h("p", { class: "hint" },
      "Ctrl+Shift+Space reads from where you are; Alt+click a sentence in the preview to read from there. ",
      "piper and Kokoro give natural voices; without either, mk uses the system's. ",
      "Kokoro needs a Python with kokoro-onnx and the model with its voices file beside it. ",
      "Other engines can be added under ", h("code", {}, "speechEngines"), " in settings.json. ",
      "A ", h("code", {}, ".mk-speech.json"), " file beside your documents, or in a folder above them, sets how their text is read: words to say differently, sections to skip, and patterns to rewrite."));

    // ---- Claude ----
    body.append(h("h3", {}, "Claude"));
    body.append(this.toggle("Ask Claude about selected text (Ctrl+J)", s.assist, (v) => this.set({ assist: v })));
    body.append(this.modelPicker(s.claudeModel));
    body.append(this.text("claude program", s.claudeProgram, "Look on PATH and in ~/.local/bin", (v) => this.set({ claudeProgram: v.trim() })));
    body.append(this.text("Account folder", s.claudeConfigDir, "Claude Code's own (~/.claude)", (v) => this.set({ claudeConfigDir: v.trim() })));
    body.append(h("p", { class: "hint" },
      "Select a word or passage and press Ctrl+J to have it explained or rewritten. Text selected in the preview can be asked about; to rewrite it, select it in the editor. ",
      "mk runs Claude Code, signed in as your own account; the selection and the document around it go to Anthropic. ",
      "Edit document sends the whole document and lets Claude Code edit a copy of it in a temporary folder. ",
      "A rewrite or document edit is shown first and changes the document only when you accept it. ",
      "The account folder is Claude Code's ", h("code", {}, "CLAUDE_CONFIG_DIR"), ": point it at another folder to use another account, and sign in from the Claude panel."));

    body.append(this.toggle("Full access: every Claude Code tool, no permission prompts", s.claudeFullAccess, (v) => this.set({ claudeFullAccess: v })));
    body.append(h("p", { class: "hint" },
      "On, Claude Code runs as it does in a terminal: it can read and edit any file you can, run commands, search the web and use your MCP servers, ",
      "with your own settings, hooks and CLAUDE.md, and never stops to ask. Text in a document you ask about can steer it too, so turn this off for documents you do not trust. ",
      "Off, an ask has no tools and a document edit reaches only a temporary copy."));

    // History: the panel's own, and Claude Code's sessions.
    body.append(this.toggle("Keep conversations after mk closes", s.claudeKeepChats, (v) => this.set({ claudeKeepChats: v })));
    const forgetChats = h("button", {}, "Clear saved conversations") as HTMLButtonElement;
    forgetChats.hidden = true;
    forgetChats.onclick = () => void this.hooks.clearChats().then(() => { forgetChats.hidden = true; }).catch((e) => { forgetChats.textContent = String(e); });
    void api.chatsCount().then((n) => {
      if (!n) return;
      forgetChats.textContent = `Clear saved conversations (${n})`;
      forgetChats.hidden = false;
    }).catch(() => {});
    body.append(h("p", { class: "hint" },
      "Saved in assist-chats.json in mk's settings folder (the last 50, readable by you alone), with the selected text and Claude's answers in them, ",
      "so a conversation carries on after a restart. Off, they last until mk closes."), h("div", { class: "field" }, forgetChats));
    body.append(this.toggle("Keep a history of questions and answers", s.claudeHistory, (v) => this.set({ claudeHistory: v })));
    const forget = h("button", {}, "Clear saved history") as HTMLButtonElement;
    forget.hidden = true;
    forget.onclick = () => void api.historyClear().then(() => { forget.hidden = true; }).catch((e) => { forget.textContent = String(e); });
    void api.historyCount().then((n) => {
      if (!n) return;
      forget.textContent = `Clear saved history (${n} ${n === 1 ? "entry" : "entries"})`;
      forget.hidden = false;
    }).catch(() => {});
    body.append(h("div", { class: "field" }, forget));
    body.append(this.toggle("Let Claude Code keep each request as a session", s.claudeKeepSessions, (v) => this.set({ claudeKeepSessions: v })));
    const where = h("code", {}, "claude-sessions");
    void api.claudeSessionsDir().then((d) => { where.textContent = d; }).catch(() => {});
    body.append(h("p", { class: "hint" },
      "The Claude panel's History button shows what was asked since mk started. With a history kept, it also shows earlier ones: the selection, the question and the answer ",
      "(not the text sent around them) are saved, the last 100, in assist-history.json in mk's settings folder, readable by you alone. Turning this off stops saving but keeps the file until you clear it. ",
      "Letting Claude Code keep sessions runs every request in one folder, ", where, ", where ", h("code", {}, "claude --resume"),
      " lists them by name. Claude Code then stores each request whole, the document text sent with it included, among its own sessions (in ~/.claude, or the account folder above), until you delete them there."));

    // ---- grammar ----
    body.append(h("h3", {}, "Harper"));
    body.append(this.toggle("Check spelling and grammar", s.grammar, (v) => this.set({ grammar: v })));
    body.append(this.select("Dialect", s.dialect, DIALECTS.map((x) => [x, x]), (v) => { this.set({ dialect: v }); this.hooks.relint(); }));
    const ignored = this.hooks.ignoredCount();
    if (ignored > 0) {
      const b = h("button", {}, `Restore ${ignored} ignored issue${ignored === 1 ? "" : "s"} in this file`);
      b.onclick = () => { this.hooks.clearIgnored(); this.build(); };
      body.append(h("div", { class: "row" }, b));
    }

    // ---- dictionary ----
    body.append(h("h3", {}, "Personal dictionary"));
    const input = h("input", { type: "text", placeholder: "Add a word…", spellcheck: "false" }) as HTMLInputElement;
    const add = h("button", {}, "Add");
    const addWord = async () => {
      const w = input.value.trim();
      if (!w) return;
      try {
        this.words = await api.wordAdd(w);
        this.hooks.relint();
        this.build();
        (this.dlg.querySelector(".dict-add input") as HTMLInputElement | null)?.focus();
      } catch (e) {
        input.setCustomValidity(String(e));
        input.reportValidity();
      }
    };
    add.onclick = addWord;
    input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void addWord(); } };
    input.oninput = () => input.setCustomValidity("");
    body.append(h("div", { class: "row dict-add" }, input, add));
    const list = h("div", { class: "chips" });
    if (this.words.length === 0) list.append(h("span", { class: "hint" }, "Words you add from a spelling issue land here."));
    for (const w of this.words) {
      const x = h("button", { class: "chip-x", "aria-label": `Remove ${w}` }, "✕");
      x.onclick = async () => { this.words = await api.wordRemove(w); this.hooks.relint(); this.build(); };
      list.append(h("span", { class: "chip" }, w, x));
    }
    body.append(list);

    // ---- rules ----
    const overrides = Object.keys(s.rules).length;
    body.append(h("h3", {}, `Rules `, h("span", { class: "hint" }, `${this.rules.filter((r) => r.enabled).length} of ${this.rules.length} on`)));
    const search = h("input", { type: "search", placeholder: "Filter rules…", value: this.filter }) as HTMLInputElement;
    const reset = h("button", {}, "Reset to Harper defaults");
    reset.disabled = overrides === 0;
    reset.onclick = async () => {
      this.set({ rules: {} });
      this.rules = await api.rules();
      this.hooks.relint();
      this.build();
    };
    body.append(h("div", { class: "row" }, search, reset));
    const ruleList = h("div", { class: "rules" });
    const fill = () => {
      ruleList.replaceChildren();
      const q = this.filter.toLowerCase();
      for (const r of this.rules) {
        const label = ruleLabel(r.name);
        if (q && !label.toLowerCase().includes(q) && !r.name.toLowerCase().includes(q) && !r.description.toLowerCase().includes(q)) continue;
        const cb = h("input", { type: "checkbox" }) as HTMLInputElement;
        cb.checked = r.enabled;
        cb.onchange = async () => {
          r.enabled = cb.checked;
          const rules = { ...this.hooks.current().rules, [r.name]: cb.checked };
          this.set({ rules });
          this.hooks.relint();
        };
        const desc = h("div", { class: "rule-desc" });
        desc.innerHTML = DOMPurify.sanitize(inline.renderInline(r.description));
        ruleList.append(h("label", { class: "rule" }, cb, h("div", {}, h("div", { class: "rule-name" }, label), desc)));
      }
      if (!ruleList.childElementCount) ruleList.append(h("div", { class: "hint" }, "No rule matches."));
    };
    search.oninput = () => { this.filter = search.value; fill(); };
    fill();
    body.append(ruleList);

    // ---- about ----
    const about = h("p", { class: "hint about" });
    void api.about().then((a) => {
      about.textContent = `mk ${a.version} · Harper ${a.harper} · settings in ${a.config_dir}`;
    });
    body.append(about);

    body.scrollTop = scroll;
  }

  private field(label: string, control: HTMLElement) {
    return h("label", { class: "field" }, h("span", {}, label), control);
  }

  private toggle(label: string, value: boolean, set: (v: boolean) => void) {
    const cb = h("input", { type: "checkbox" }) as HTMLInputElement;
    cb.checked = value;
    cb.onchange = () => set(cb.checked);
    return h("label", { class: "field check" }, cb, h("span", {}, label));
  }

  private select(label: string, value: string, options: string[][], set: (v: string) => void) {
    const sel = h("select");
    for (const [v, text] of options) {
      const o = h("option", { value: v }, text);
      if (v === value) o.selected = true;
      sel.append(o);
    }
    sel.onchange = () => set(sel.value);
    return this.field(label, sel);
  }

  private number(label: string, value: number, min: number, max: number, set: (v: number) => void) {
    const inp = h("input", { type: "number", min: String(min), max: String(max), value: String(value) }) as HTMLInputElement;
    inp.onchange = () => {
      const v = Math.round(Number(inp.value));
      if (Number.isFinite(v)) set(Math.min(max, Math.max(min, v)));
    };
    return this.field(label, inp);
  }

  /**
   * The model Claude Code is run with (`--model`): the latest of a family by
   * its alias, a particular version by its full name, or any other name typed in,
   * for models newer than this list.
   */
  private modelPicker(value: string) {
    const sel = h("select") as HTMLSelectElement;
    const add = (parent: HTMLElement, v: string, label: string) => parent.append(h("option", { value: v }, label));
    add(sel, "", "Claude Code's default");
    for (const [group, models] of CLAUDE_MODELS) {
      const g = h("optgroup", { label: group });
      for (const [v, label] of models) add(g, v, label);
      sel.append(g);
    }
    add(sel, OTHER_MODEL, "Another model…");
    const known = [...sel.options].some((o) => o.value === value && o.value !== OTHER_MODEL);
    sel.value = known ? value : OTHER_MODEL;

    const other = h("input", { type: "text", value: known ? "" : value, placeholder: "Full model name, e.g. claude-opus-5-5" }) as HTMLInputElement;
    const otherField = this.field("Model name", other);
    otherField.hidden = known;
    other.onchange = () => { const v = other.value.trim(); if (v) this.set({ claudeModel: v }); };
    sel.onchange = () => {
      otherField.hidden = sel.value !== OTHER_MODEL;
      if (sel.value === OTHER_MODEL) { other.focus(); return; }
      this.set({ claudeModel: sel.value });
    };
    return h("div", {}, this.field("Model", sel), otherField);
  }

  private text(label: string, value: string, placeholder: string, set: (v: string) => void) {
    const inp = h("input", { type: "text", value, placeholder }) as HTMLInputElement;
    inp.onchange = () => set(inp.value);
    return this.field(label, inp);
  }
}
