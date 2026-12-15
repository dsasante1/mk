import { describe, expect, it } from "vitest";
import type { SpeechEngine, SpeechInfo } from "./api";
import { autoChoice, parseVoice, voiceLabel, voiceSetting } from "./speech-engine";

const engine = (id: string, voices: string[], extra: Partial<SpeechEngine> = {}): SpeechEngine => ({
  id, name: id, program: `/bin/${id}`, problem: null, defaultVoice: null,
  voices: voices.map((v) => ({ id: v, name: v })), ...extra,
});

describe("voice settings", () => {
  it("reads engine and voice, and old bare piper paths", () => {
    expect(parseVoice("")).toBeNull();
    expect(parseVoice("kokoro:af_heart")).toEqual({ engine: "kokoro", voice: "af_heart" });
    expect(parseVoice("system:Alex")).toEqual({ engine: "system", voice: "Alex" });
    expect(parseVoice("piper:/v/en_GB-alan-medium.onnx")).toEqual({ engine: "piper", voice: "/v/en_GB-alan-medium.onnx" });
    expect(parseVoice("/v/en_GB-alan-medium.onnx")).toEqual({ engine: "piper", voice: "/v/en_GB-alan-medium.onnx" });
    expect(parseVoice("C:\\voices\\x.onnx")).toEqual({ engine: "piper", voice: "C:\\voices\\x.onnx" });
    expect(parseVoice(voiceSetting("espeak", ""))).toEqual({ engine: "espeak", voice: "" });
  });

  it("labels piper and Kokoro voices, and leaves others alone", () => {
    expect(voiceLabel("piper", "en_US-ryan-high")).toBe("Ryan (US English, high)");
    expect(voiceLabel("kokoro", "bf_emma")).toBe("Emma (British English, female)");
    expect(voiceLabel("kokoro", "am_michael")).toBe("Michael (American English, male)");
    expect(voiceLabel("kokoro", "odd")).toBe("odd");
    expect(voiceLabel("espeak", "en-gb")).toBe("en-gb");
  });
});

describe("automatic voice", () => {
  it("takes the first usable engine, in its suggested voice", () => {
    const info: SpeechInfo = {
      engines: [
        engine("piper", [], { problem: "piper is not installed", program: null }),
        engine("kokoro", ["af_bella", "af_heart"], { defaultVoice: "af_heart" }),
        engine("espeak", ["en"]),
      ],
    };
    const c = autoChoice(info)!;
    expect([c.engine.id, c.voice.id]).toEqual(["kokoro", "af_heart"]);
  });

  it("keeps piper's preference for a British, then medium, voice", () => {
    const c = autoChoice({ engines: [engine("piper", ["en_US-ryan-high", "en_US-amy-medium"]), engine("kokoro", ["af_heart"])] })!;
    expect([c.engine.id, c.voice.id]).toEqual(["piper", "en_US-amy-medium"]);
  });

  it("is nothing when nothing is usable", () => {
    expect(autoChoice({ engines: [engine("kokoro", [], { problem: "Kokoro is not installed" })] })).toBeNull();
  });
});
