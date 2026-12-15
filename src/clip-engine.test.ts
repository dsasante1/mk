import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Each speechSay waits until the test lets it finish, so the test sees which
// sentences are being made at once.
const pending: { text: string; done: () => void }[] = [];
vi.mock("./api", () => ({
  api: {
    speechSay: (text: string) =>
      new Promise<ArrayBuffer>((resolve) => pending.push({ text, done: () => resolve(new ArrayBuffer(4)) })),
  },
}));

import { ClipEngine } from "./speech-engine";

/** An <audio> that never ends by itself, so reading stays on one sentence. */
class FakeAudio {
  src = "";
  playbackRate = 1;
  defaultPlaybackRate = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play() { return Promise.resolve(); }
  pause() {}
  removeAttribute() {}
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const asked = () => pending.map((p) => p.text);
async function finish(text: string) {
  pending.find((p) => p.text === text)!.done();
  pending.splice(pending.findIndex((p) => p.text === text), 1);
  await flush();
}

describe("ClipEngine", () => {
  beforeEach(() => {
    pending.length = 0;
    vi.stubGlobal("Audio", FakeAudio);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("asks for the sentence it needs alone, then the next ones one at a time", async () => {
    const started: number[] = [];
    const e = new ClipEngine("kokoro", { id: "af_heart", name: "af_heart" }, { start: (i) => started.push(i), done() {}, error() {} });
    e.speak(["a", "b", "c", "d"], 0);
    await flush();
    expect(asked()).toEqual(["a"]);
    await finish("a");
    expect(started).toEqual([0]);
    expect(asked()).toEqual(["b"]);
    await finish("b");
    expect(asked()).toEqual(["c"]);
    await finish("c");
    expect(asked()).toEqual([]);
  });

  it("after a jump, the new sentence waits behind at most one stale one", async () => {
    const e = new ClipEngine("kokoro", { id: "af_heart", name: "af_heart" }, { start() {}, done() {}, error() {} });
    e.speak(["a", "b", "c", "d", "e", "f"], 0);
    await flush();
    await finish("a");
    expect(asked()).toEqual(["b"]);
    e.speak(["a", "b", "c", "d", "e", "f"], 4);
    await flush();
    expect(asked()).toEqual(["b", "e"]);
    await finish("b");
    // The stale prefetch does not carry on to c.
    expect(asked()).toEqual(["e"]);
  });
});
