// The voices: an engine on the Rust side (piper, Kokoro, or one added in
// settings.json), or the webview's own.
//
// Both take a list of sentences and a place to start, say when each sentence
// begins, and pause, resume and stop. The reader does not care which it has.
//
// The Rust-side engines are the good ones. Each sentence is synthesised there
// and comes back as a WAV that an <audio> element plays, so a pause lands
// mid-word and resume carries on from there. Speed is the element's playback
// rate, with pitch kept: a speed change is heard at once and needs no new
// audio. The next two sentences are made while the current one plays, which
// is what keeps the reading gapless; recent ones are kept, so stepping back a
// sentence replays instantly.
//
// The webview's speech is the fallback when no engine is installed. On macOS
// and Windows its voices are the system's and good; on Linux WebKitGTK uses
// Flite, which is clear but robotic.

import { api, type SpeechEngine, type SpeechInfo, type Voice } from "./api";

export interface EngineEvents {
  /** Sentence `index` has begun. */
  start(index: number): void;
  /** The last sentence has ended. */
  done(): void;
  error(message: string): void;
}

export interface Engine {
  readonly label: string;
  /** Read `texts` from `from` on, replacing anything already playing. */
  speak(texts: string[], from: number): void;
  pause(): void;
  resume(): void;
  stop(): void;
  setRate(rate: number): void;
  dispose(): void;
}

/** How many sentences to synthesise ahead of the one playing. */
const AHEAD = 2;
/** How many finished clips to keep, for stepping back. */
const KEEP = 24;

/** Sentences made by an engine on the Rust side, played as WAV clips. */
export class ClipEngine implements Engine {
  readonly label: string;
  private audio = new Audio();
  private texts: string[] = [];
  /** Bumped by every speak and stop; a run that finds it changed gives up. */
  private gen = 0;
  private paused = false;
  private rate = 1;
  private clips = new Map<string, Promise<string>>();
  /** Resolves the wait on the clip now playing, so stop() can end it at once. */
  private finish: (() => void) | null = null;

  constructor(private engine: string, private voice: Voice, private ev: EngineEvents) {
    this.label = voiceLabel(engine, voice.name);
  }

  speak(texts: string[], from: number) {
    this.stop();
    this.texts = texts;
    this.paused = false;
    void this.run(++this.gen, from);
  }

  private async run(gen: number, from: number) {
    for (let i = from; i < this.texts.length; i++) {
      // The sentence needed now is asked for on its own. A server engine
      // such as Kokoro makes one sentence at a time and in no set order, so
      // asking for the next ones as well could leave this one waiting.
      let url: string;
      try {
        url = await this.clip(this.texts[i]);
      } catch (e) {
        if (gen === this.gen) { this.ev.error(String(e)); this.stop(); }
        return;
      }
      if (gen !== this.gen) return;
      void this.prefetch(gen, i + 1);
      this.ev.start(i);
      await this.play(url);
      if (gen !== this.gen) return;
    }
    if (gen === this.gen) this.ev.done();
  }

  /**
   * The next sentences, made while the current one plays, one at a time: a
   * request already sent cannot be taken back, so after a jump elsewhere the
   * new sentence waits behind at most one that is no longer wanted.
   */
  private async prefetch(gen: number, from: number) {
    const end = Math.min(from + AHEAD, this.texts.length);
    for (let k = from; k < end; k++) {
      if (gen !== this.gen) return;
      await this.clip(this.texts[k]).catch(() => {});
    }
  }

  /** The clip for `text`, made once and kept for a while. */
  private clip(text: string): Promise<string> {
    let p = this.clips.get(text);
    if (p) {
      // Most recently used goes to the back, so the oldest is dropped first.
      this.clips.delete(text);
      this.clips.set(text, p);
      return p;
    }
    p = api.speechSay(text, this.engine, this.voice.id).then((buf) => URL.createObjectURL(new Blob([buf], { type: "audio/wav" })));
    p.catch(() => this.clips.delete(text));
    this.clips.set(text, p);
    while (this.clips.size > KEEP) {
      const [oldest, old] = this.clips.entries().next().value as [string, Promise<string>];
      this.clips.delete(oldest);
      void old.then((u) => { if (this.audio.src !== u) URL.revokeObjectURL(u); }).catch(() => {});
    }
    return p;
  }

  /**
   * A new element per sentence. Reusing one lets an `ended` already queued
   * for the last clip arrive after the next has started, and end it at once.
   */
  private play(url: string): Promise<void> {
    return new Promise((resolve) => {
      this.audio.pause();
      const a = new Audio();
      // Pitch stays put when the speed changes.
      (a as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
      this.audio = a;
      const end = () => { a.onended = a.onerror = null; if (this.finish === end) this.finish = null; resolve(); };
      this.finish = end;
      a.onended = end;
      a.onerror = () => { this.ev.error("could not play the audio"); end(); };
      a.src = url;
      // A new source resets the rate to the default, so set both.
      a.defaultPlaybackRate = this.rate;
      a.playbackRate = this.rate;
      if (!this.paused) void a.play().catch(() => {});
    });
  }

  pause() {
    this.paused = true;
    this.audio.pause();
  }

  resume() {
    this.paused = false;
    if (this.finish) void this.audio.play().catch(() => {});
  }

  stop() {
    this.gen++;
    this.paused = false;
    this.audio.pause();
    this.finish?.();
  }

  setRate(rate: number) {
    this.rate = rate;
    this.audio.defaultPlaybackRate = rate;
    this.audio.playbackRate = rate;
  }

  dispose() {
    this.stop();
    for (const p of this.clips.values()) void p.then((u) => URL.revokeObjectURL(u)).catch(() => {});
    this.clips.clear();
    this.audio.removeAttribute("src");
  }
}

/** The webview's own voices. */
export function systemVoices(): SpeechSynthesisVoice[] {
  return typeof speechSynthesis === "undefined" ? [] : speechSynthesis.getVoices();
}

export class SystemEngine implements Engine {
  readonly label: string;
  private texts: string[] = [];
  private gen = 0;
  private rate = 1;
  private index = 0;
  private voice: SpeechSynthesisVoice | null;

  constructor(voiceName: string | null, private ev: EngineEvents) {
    const all = systemVoices();
    this.voice = (voiceName && all.find((v) => v.name === voiceName)) || all.find((v) => v.default) || all[0] || null;
    this.label = this.voice ? this.voice.name : "system voice";
  }

  speak(texts: string[], from: number) {
    this.stop();
    this.texts = texts;
    this.say(++this.gen, from);
  }

  /** One utterance at a time, so each sentence's start is known. */
  private say(gen: number, i: number) {
    if (gen !== this.gen) return;
    if (i >= this.texts.length) { this.ev.done(); return; }
    this.index = i;
    const u = new SpeechSynthesisUtterance(this.texts[i]);
    if (this.voice) u.voice = this.voice;
    u.rate = this.rate;
    u.onstart = () => { if (gen === this.gen) this.ev.start(i); };
    u.onend = () => this.say(gen, i + 1);
    u.onerror = (e) => {
      if (gen !== this.gen || e.error === "interrupted" || e.error === "canceled") return;
      this.ev.error(`speech failed: ${e.error}`);
    };
    speechSynthesis.speak(u);
  }

  pause() { speechSynthesis.pause(); }
  resume() { speechSynthesis.resume(); }

  stop() {
    this.gen++;
    speechSynthesis.cancel();
  }

  /** An utterance keeps the rate it started with, so the current one is restarted. */
  setRate(rate: number) {
    if (rate === this.rate) return;
    this.rate = rate;
    if (speechSynthesis.speaking && !speechSynthesis.paused) this.speak(this.texts, this.index);
  }

  dispose() { this.stop(); }
}

/** What `speechVoice` asks for: an engine and one of its voices, or null for automatic. */
export function parseVoice(setting: string): { engine: string; voice: string } | null {
  if (!setting) return null;
  // Engine ids are two or more characters, so a Windows path's "C:" is not one.
  const m = /^([A-Za-z0-9_-]{2,}):(.*)$/s.exec(setting);
  // A bare path is how older builds saved a piper voice.
  return m ? { engine: m[1], voice: m[2] } : { engine: "piper", voice: setting };
}

export function voiceSetting(engine: string, voice: string): string {
  return `${engine}:${voice}`;
}

const PIPER_LANGS: Record<string, string> = { en: "English", fr: "French", de: "German", es: "Spanish", pt: "Portuguese", it: "Italian", nl: "Dutch" };
const KOKORO_LANGS: Record<string, string> = {
  a: "American English", b: "British English", e: "Spanish", f: "French", h: "Hindi", i: "Italian", j: "Japanese", p: "Brazilian Portuguese", z: "Mandarin",
};

const title = (s: string) => s.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * A readable name for a voice: piper's "en_US-ryan-high" → "Ryan (US English,
 * high)", Kokoro's "bf_emma" → "Emma (British English, female)". Other names
 * are shown as they are.
 */
export function voiceLabel(engine: string, name: string): string {
  if (engine === "kokoro") {
    const k = /^([a-z])([fm])_(.+)$/.exec(name);
    if (k && KOKORO_LANGS[k[1]]) return `${title(k[3])} (${KOKORO_LANGS[k[1]]}, ${k[2] === "f" ? "female" : "male"})`;
    return name;
  }
  const m = /^([a-z]{2,3})_([A-Z]{2})-(.+?)-(x_low|low|medium|high)$/.exec(name);
  if (!m) return name;
  return `${title(m[3])} (${m[2]} ${PIPER_LANGS[m[1]] ?? m[1]}, ${m[4].replace("_", "-")})`;
}

/**
 * The piper voice to use when Settings say "automatic": a British voice if
 * there is one, then a medium-quality one (several times faster to make than
 * a high one, which matters when each sentence is made as it is read), then
 * whatever there is.
 */
export function autoPiperVoice<T extends { name: string }>(voices: T[]): T | null {
  return voices.find((v) => v.name.startsWith("en_GB")) ?? voices.find((v) => v.name.endsWith("-medium")) ?? voices[0] ?? null;
}

/** The engines that can be used now. */
export function usable(info: SpeechInfo): SpeechEngine[] {
  return info.engines.filter((e) => !e.problem && e.voices.length > 0);
}

/**
 * "Automatic": the first usable engine, in the order Settings lists them, in
 * the voice it suggests.
 */
export function autoChoice(info: SpeechInfo): { engine: SpeechEngine; voice: Voice } | null {
  for (const engine of usable(info)) {
    const voice = engine.id === "piper"
      ? autoPiperVoice(engine.voices)
      : engine.voices.find((v) => v.id === engine.defaultVoice) ?? engine.voices[0];
    if (voice) return { engine, voice };
  }
  return null;
}
