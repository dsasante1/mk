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
  | { kind: "failed"; code: string; message: string }
  | { kind: "done"; isError: boolean; result: string; cost: number | null };

export const api = {
  launch: () => invoke<Launch>("launch"),
  readFile: (path: string) => invoke<Doc>("read_file", { path }),
  writeFile: (path: string, content: string) => invoke<number | null>("write_file", { path, content }),
  fileMtime: (path: string) => invoke<number | null>("file_mtime", { path }),
  lint: (text: string) => invoke<Issue[]>("lint", { text }),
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
  /** Resolves when the answer is complete; rejects with "cancelled" if stopped. */
  claudeAsk: (id: number, system: string, prompt: string, onEvent: (e: ClaudeEvent) => void) => {
    const ch = new Channel<ClaudeEvent>();
    ch.onmessage = onEvent;
    return invoke<void>("claude_ask", { id, system, prompt, onEvent: ch });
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
};

export const DIALECTS = ["American", "British", "Canadian", "Australian", "Indian"];
