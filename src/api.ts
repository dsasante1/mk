// The Rust side, typed. Every `invoke` in the app goes through here, so a
// renamed command is one compile error rather than a silent runtime failure.

import { Channel, invoke } from "@tauri-apps/api/core";

export interface Fix {
  label: string;
  from: number;
  to: number;
  insert: string;
}

/** One Harper finding. Offsets are UTF-16 code units, as CodeMirror counts. */
export interface Issue {
  from: number;
  to: number;
  rule: string;
  kind: string;
  message: string;
  text: string;
  fixes: Fix[];
  hash: string;
}

export interface Rule {
  name: string;
  description: string;
  enabled: boolean;
}

export type Theme = "system" | "dark" | "light";
export type View = "edit" | "split" | "preview";

export interface Settings {
  theme: Theme;
  view: View;
  fontSize: number;
  editorFont: string;
  lineNumbers: boolean;
  wrap: boolean;
  syncScroll: boolean;
  sectionNav: boolean;
  split: number;
  /** Width of the docked Claude panel in pixels; 0 means the default. */
  assistWidth: number;
  problemsOpen: boolean;
  grammar: boolean;
  dialect: string;
  autoSave: boolean;
  rules: Record<string, boolean>;
  /**
   * The voice as `<engine>:<voice>`: `piper:<model path>`, `kokoro:af_heart`,
   * `system:<name>` for a webview voice, or "" for automatic. A bare model
   * path, as older builds saved, is a piper voice.
   */
  speechVoice: string;
  /** Read-aloud speed as a playback rate; 1 is the voice's own pace. */
  speechRate: number;
  speechSkipCode: boolean;
  /** The piper program; "" means look in the usual places. */
  speechPiper: string;
  /** The Python with kokoro-onnx; "" means `kokoro/.venv` in the settings folder. */
  speechKokoroPython: string;
  /** The Kokoro model, voices file beside it; "" means look in `kokoro/` in the settings folder. */
  speechKokoroModel: string;
  /** More engines, added by hand in settings.json (see `EngineSpec` in settings.rs). */
  speechEngines: EngineSpec[];
  /** Ask Claude Code about the selection (Ctrl+J). Off until turned on: it sends document text to Anthropic. */
  assist: boolean;
  /** The `claude` program; "" means look on PATH and in the usual places. */
  claudeProgram: string;
  /** `CLAUDE_CONFIG_DIR` for the account to use; "" means Claude Code's own. */
  claudeConfigDir: string;
  /** A model alias (`sonnet`, `opus`, `haiku`) or full name; "" is Claude Code's default. */
  claudeModel: string;
  /** Save the Claude panel's questions and answers (`assist-history.json`); off keeps them until mk closes. */
  claudeHistory: boolean;
  /** Save the Claude panel's conversations (`assist-chats.json`) so they outlast a restart. */
  claudeKeepChats: boolean;
  /** Let Claude Code keep each request as a session, resumable with `claude --resume` in mk's `claude-sessions` folder. */
  claudeKeepSessions: boolean;
  /** Every Claude Code tool, the user's own settings, and no permission prompts; off is the sandbox. */
  claudeFullAccess: boolean;
  /** How the editor and preview sides are split into panes (panes.ts); checked on load. */
  panes?: { editor?: unknown; preview?: unknown };
  // Keys a newer build wrote ride along untouched.
  [extra: string]: unknown;
}

export interface Doc {
  path: string;
  content: string;
  mtime: number | null;
}

export interface Launch {
  paths: string[];
  view: View | null;
}

export interface EngineSpec {
  id: string;
  name?: string;
  kind: "command" | "server";
  command: string[];
  voices?: string[];
}

export interface Voice {
  /** What the engine is given: a model path for piper, a name for others. */
  id: string;
  /** e.g. `en_US-ryan-high` or `af_heart`. */
  name: string;
}

export interface SpeechEngine {
  id: string;
  name: string;
  /** The program in use, if one was found. */
  program: string | null;
  /** Why it cannot be used, if it cannot. */
  problem: string | null;
  voices: Voice[];
  defaultVoice: string | null;
}

export interface SpeechInfo {
  engines: SpeechEngine[];
}

export interface RulesFile {
  path: string;
  text: string;
}

/** Where a document was left, by sentence index and that sentence's text. */
export interface Place {
  path: string;
  sentence: number;
  text: string;
}

export interface About {
  version: string;
  harper: string;
  config_dir: string;
}

/** Who Claude Code is signed in as, or why it cannot be used. */
export interface ClaudeStatus {
  program: string | null;
  problem: string | null;
  loggedIn: boolean;
  /** `claude.ai` for a subscription; something else for an API key or a cloud provider. */
  authMethod: string | null;
  email: string | null;
  configDir: string | null;
  /** `firstParty` is Anthropic; otherwise where the environment sends requests (Bedrock, Vertex…). */
  apiProvider: string | null;
}

/** One piece of an answer, as it streams (`claude.rs` `Event`). */
export type ClaudeEvent =
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string }
  | { kind: "failed"; code: string; message: string }
  | { kind: "done"; isError: boolean; result: string; cost: number | null };

/** One finished request in the Claude panel's history (`history.rs` `Entry`). */
/** One message or transcript turn of a saved conversation (`chats.rs` `Item`). */
export interface ChatItem {
  role: "you" | "claude";
  text: string;
  /** For a message: an excerpt of what it was about. */
  ctx: string;
  /** For a message: a line under Claude's answer. */
  note: string;
}

/** A saved conversation (`chats.rs` `Chat`). */
export interface SavedChat {
  id: string;
  title: string;
  time: number;
  doc: string;
  messages: ChatItem[];
  turns: ChatItem[];
}

export interface HistoryEntry {
  id: string;
  /** Milliseconds since 1970. */
  time: number;
  /** `ask`, `explain`, `define`, a rewrite (`clearer`, `edit`, …) or `document`. */
  action: string;
  /** The document's file name. */
  doc: string;
  selection: string;
  question: string;
  answer: string;
  /** What became of a suggestion; "" for an answer. */
  outcome: string;
}

export const api = {
  launch: () => invoke<Launch>("launch"),
  readFile: (path: string) => invoke<Doc>("read_file", { path }),
  writeFile: (path: string, content: string) => invoke<number | null>("write_file", { path, content }),
  fileMtime: (path: string) => invoke<number | null>("file_mtime", { path }),
  lint: (text: string, markdown = true) => invoke<Issue[]>("lint", { text, markdown }),
  rules: () => invoke<Rule[]>("grammar_rules"),
  settingsGet: () => invoke<Settings>("settings_get"),
  settingsSet: (value: Settings) => invoke<void>("settings_set", { value }),
  words: () => invoke<string[]>("words_get"),
  wordAdd: (word: string) => invoke<string[]>("word_add", { word }),
  wordRemove: (word: string) => invoke<string[]>("word_remove", { word }),
  ignoredGet: (path: string) => invoke<string[]>("ignored_get", { path }),
  ignoreAdd: (path: string, hash: string) => invoke<void>("ignore_add", { path, hash }),
  ignoreClear: (path: string) => invoke<void>("ignore_clear", { path }),
  recentGet: () => invoke<string[]>("recent_get"),
  recentAdd: (path: string) => invoke<string[]>("recent_add", { path }),
  recentClear: () => invoke<void>("recent_clear"),
  about: () => invoke<About>("about"),
  speechInfo: () => invoke<SpeechInfo>("speech_info"),
  /** One sentence as WAV bytes. */
  speechSay: (text: string, engine: string, voice: string) => invoke<ArrayBuffer>("speech_say", { text, engine, voice }),
  speechRules: (path: string) => invoke<RulesFile | null>("speech_rules", { path }),
  placeGet: (path: string) => invoke<Place | null>("speech_place_get", { path }),
  placeSet: (place: Place) => invoke<void>("speech_place_set", { place }),
  claudeStatus: () => invoke<ClaudeStatus>("claude_status"),
  /**
   * Resolves when the answer is complete; rejects with "cancelled" if stopped.
   * `label` names the Claude Code session when sessions are kept (`--name`).
   */
  claudeAsk: (id: number, system: string, prompt: string, onEvent: (e: ClaudeEvent) => void, label = "") => {
    const ch = new Channel<ClaudeEvent>();
    ch.onmessage = onEvent;
    return invoke<void>("claude_ask", { id, label, system, prompt, onEvent: ch });
  },
  /**
   * Have Claude Code edit a copy of `document` (never the file on disk).
   * Resolves with the copy as it was left, or null when it answered with a
   * failure, which `onEvent` was given; rejects with "cancelled" if stopped.
   */
  /** `markdown` false names Claude's copy `document.txt`, for a plain-text file. */
  claudeEdit: (id: number, system: string, prompt: string, document: string, onEvent: (e: ClaudeEvent) => void, label = "", markdown = true) => {
    const ch = new Channel<ClaudeEvent>();
    ch.onmessage = onEvent;
    return invoke<string | null>("claude_edit", { id, label, system, prompt, document, markdown, onEvent: ch });
  },
  claudeCancel: (id: number) => invoke<void>("claude_cancel", { id }),
  /** Resolves with whether the sign-in worked, once the CLI exits. */
  claudeLogin: (onOutput: (chunk: string) => void) => {
    const ch = new Channel<string>();
    ch.onmessage = onOutput;
    return invoke<boolean>("claude_login", { onOutput: ch });
  },
  claudeLoginCode: (code: string) => invoke<void>("claude_login_code", { code }),
  claudeLoginCancel: () => invoke<void>("claude_login_cancel"),
  /** Where kept Claude Code sessions run (`claude --resume` there lists them). */
  claudeSessionsDir: () => invoke<string>("claude_sessions_dir"),
  /** Saved history, newest first; empty while saving is off. */
  historyGet: () => invoke<HistoryEntry[]>("assist_history_get"),
  historyAdd: (entry: HistoryEntry) => invoke<void>("assist_history_add", { entry }),
  historyOutcome: (id: string, outcome: string) => invoke<void>("assist_history_outcome", { id, outcome }),
  historyClear: () => invoke<void>("assist_history_clear"),
  historyCount: () => invoke<number>("assist_history_count"),
  chatsGet: () => invoke<SavedChat[]>("assist_chats_get"),
  chatsPut: (chat: SavedChat) => invoke<void>("assist_chats_put", { chat }),
  chatsDelete: (id: string) => invoke<void>("assist_chats_delete", { id }),
  chatsClear: () => invoke<void>("assist_chats_clear"),
  chatsCount: () => invoke<number>("assist_chats_count"),
};

export const DIALECTS = ["American", "British", "Canadian", "Australian", "Indian"];
