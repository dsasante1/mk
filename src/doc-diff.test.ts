import { describe, expect, it } from "vitest";
import { applyHunks, lineHunks, splitLines } from "./doc-diff";

describe("splitLines", () => {
  it("keeps each line's break, and a last line without one", () => {
    expect(splitLines("a\nb\nc")).toEqual(["a\n", "b\n", "c"]);
    expect(splitLines("a\n")).toEqual(["a\n"]);
    expect(splitLines("")).toEqual([]);
  });
});

describe("lineHunks", () => {
  it("finds nothing in equal texts", () => {
    expect(lineHunks("same\n", "same\n")).toEqual([]);
  });

  it("gives separate hunks for separate changes, with their lines", () => {
    const a = "# T\n\nOne teh.\nTwo.\nThree.\nFour teh.\n";
    const b = "# T\n\nOne the.\nTwo.\nThree.\nFour the.\n";
    const hs = lineHunks(a, b);
    expect(hs.map((h) => [h.line, h.removed, h.insert])).toEqual([
      [2, "One teh.\n", "One the.\n"],
      [5, "Four teh.\n", "Four the.\n"],
    ]);
    expect(a.slice(hs[0].from, hs[0].to)).toBe("One teh.\n");
  });

  it("handles lines added, removed and a last line without a break", () => {
    const a = "a\nb\nc";
    expect(lineHunks(a, "a\nc")).toEqual([{ from: 2, to: 4, removed: "b\n", insert: "", line: 1 }]);
    expect(lineHunks(a, "a\nb\nx\nc")).toEqual([{ from: 4, to: 4, removed: "", insert: "x\n", line: 2 }]);
    expect(applyHunks(a, lineHunks(a, "a\nb\nc\n"))).toBe("a\nb\nc\n");
  });

  it("always rebuilds the edited text", () => {
    // A fixed seed: the same cases every run.
    let seed = 7;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const words = ["alpha\n", "beta\n", "gamma\n", "delta\n", "", "x"];
    for (let i = 0; i < 300; i++) {
      const make = () => Array.from({ length: rand(12) }, () => words[rand(words.length)]).join("");
      const a = make();
      const b = make();
      const hs = lineHunks(a, b);
      expect(applyHunks(a, hs)).toBe(b);
      for (let j = 1; j < hs.length; j++) expect(hs[j].from).toBeGreaterThanOrEqual(hs[j - 1].to);
    }
  });

  it("gives one hunk for a rewrite too different to pair up line by line", () => {
    const a = Array.from({ length: 3000 }, (_, i) => `old ${i}\n`).join("");
    const b = Array.from({ length: 3000 }, (_, i) => `new ${i}\n`).join("");
    const started = performance.now();
    const hs = lineHunks(a, b);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(hs).toHaveLength(1);
    expect(applyHunks(a, hs)).toBe(b);
  });
});
