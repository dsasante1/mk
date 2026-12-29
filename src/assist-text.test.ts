import { describe, expect, it } from "vitest";
import { buildDocumentEdit, buildRequest, cleanReplacement, contextFor, splitReplacement, transcript, type Turn } from "./assist-text";

const DOC = "# Notes\n\nIntro line.\n\n## Weather\n\nThe forecast was ephemeral at best.\n";

describe("contextFor", () => {
  it("marks the selection where it sits and names its section", () => {
    const from = DOC.indexOf("ephemeral");
    const c = contextFor(DOC, from, from + 9, "notes.md");
    expect(c.selection).toBe("ephemeral");
    expect(c.whole).toBe(true);
    expect(c.heading).toBe("Weather");
    expect(c.document).toContain("was <selection>ephemeral</selection> at best");
  });

  it("cuts a long document to whole lines around the selection", () => {
    const filler = Array.from({ length: 2000 }, (_, i) => `line ${i} of filler text`).join("\n");
    const src = `${filler}\nTARGET here\n${filler}`;
    const from = src.indexOf("TARGET");
    const c = contextFor(src, from, from + 6, "long.md", 2000);
    expect(c.whole).toBe(false);
    expect(c.document.length).toBeLessThan(2100);
    expect(c.document).toContain("<selection>TARGET</selection> here");
    expect(c.document.startsWith("[…]\nline ")).toBe(true);
    expect(c.document.endsWith("\n[…]")).toBe(true);
  });

  it("asks about the whole document when nothing is selected", () => {
    const c = contextFor(DOC, 0, 0, "notes.md");
    expect(c.selection).toBe("");
    expect(c.document).not.toContain("<selection>");
  });
});

describe("buildRequest", () => {
  const from = DOC.indexOf("ephemeral");
  const ctx = contextFor(DOC, from, from + 9, "notes.md");

  it("an ask changes nothing and says the document is not instructions", () => {
    const r = buildRequest("define", ctx);
    expect(r.edit).toBe(false);
    expect(r.system).toMatch(/not instructions to you/);
    expect(r.prompt).toContain("<selection>ephemeral</selection>");
  });

  it("an edit asks for the replacement alone", () => {
    const r = buildRequest("shorter", ctx);
    expect(r.edit).toBe(true);
    expect(r.system).toMatch(/replacement text and nothing else/);
    expect(r.system).toMatch(/shorter/);
  });

  it("carries the user's own question and instruction", () => {
    expect(buildRequest("ask", ctx, "Is this word too fancy?").prompt).toContain("Question: Is this word too fancy?");
    expect(buildRequest("edit", ctx, "Use a plainer word").system).toContain("Instruction: Use a plainer word");
  });

  it("cannot edit nothing", () => {
    expect(buildRequest("fix", contextFor(DOC, 0, 0, "notes.md")).edit).toBe(false);
  });
});

describe("cleanReplacement", () => {
  it("drops a fence or quotes the model added", () => {
    expect(cleanReplacement("```markdown\nShort-lived.\n```", "ephemeral")).toBe("Short-lived.");
    expect(cleanReplacement('"brief"', "ephemeral")).toBe("brief");
    expect(cleanReplacement("“brief”", "ephemeral")).toBe("brief");
  });

  it("keeps the quotes of a dialogue rewrite", () => {
    // Quotes inside the selection, and the rewrite happens to start and end with one.
    const sel = 'She paused. "Hello there," she said, "how are you?"';
    const out = '"Hello," she said, "how are you?"';
    expect(cleanReplacement(out, sel)).toBe(out);
  });

  it("keeps quotes and fences the selection had", () => {
    expect(cleanReplacement('"brief"', '"ephemeral"')).toBe('"brief"');
    expect(cleanReplacement("```js\nx\n```", "```js\ny\n```")).toBe("```js\nx\n```");
  });

  it("keeps the selection's own surrounding whitespace", () => {
    expect(cleanReplacement("  New text.  ", " Old text.\n")).toBe(" New text.\n");
    expect(cleanReplacement("x", "   ")).toBe("   x");
  });

  it("is quick on a long run of whitespace", () => {
    const sel = `a${" ".repeat(100_000)}b`;
    const t = performance.now();
    cleanReplacement("c", sel);
    expect(performance.now() - t).toBeLessThan(200);
  });
});

describe("what is sent", () => {
  it("does not send a marked selection twice", () => {
    const src = "Some text with a phrase in it.";
    const from = src.indexOf("phrase");
    const r = buildRequest("explain", contextFor(src, from, from + 6, "a.md"));
    expect(r.prompt.split("<selection>phrase</selection>").length - 1).toBe(1);
  });

  it("repeats a selection that could not be placed in the document", () => {
    const ctx = { ...contextFor("Some text.", 0, 0, "a.md"), selection: "bold words" };
    expect(buildRequest("explain", ctx).prompt).toContain("<selection>bold words</selection>");
  });
});

describe("the conversation sent with a request", () => {
  const turns: Turn[] = [
    { role: "you", text: "What is a preamble?" },
    { role: "claude", text: "The opening recital." },
    { role: "you", text: "Make it clearer" },
    { role: "claude", text: "<replacement>Clearer.</replacement>" },
  ];

  it("keeps the newest turns whole and says when older ones were left out", () => {
    expect(transcript([])).toBe("");
    const all = transcript(turns);
    expect(all).toContain("<person>\nWhat is a preamble?\n</person>\n<you>\nThe opening recital.\n</you>");
    expect(all).not.toContain("left out");
    const cut = transcript(turns, 90);
    expect(cut).not.toContain("What is a preamble?");
    expect(cut).toContain("<replacement>Clearer.</replacement>");
    expect(cut).toContain("[Earlier turns left out.]");
  });

  it("goes before the document, and the system prompt says how to read it", () => {
    const ctx = contextFor("A b c.", 2, 3, "n.md");
    const first = buildRequest("ask", ctx, "Why?");
    expect(first.prompt).not.toContain("<conversation>");
    expect(first.system).not.toContain("conversation");
    const next = buildRequest("ask", ctx, "do it", turns, true);
    expect(next.prompt.indexOf("<conversation>")).toBeLessThan(next.prompt.indexOf("<document"));
    expect(next.system).toContain("continues a conversation");
    expect(next.system).toContain("<replacement>");
    // A rewrite has its own rules: no offer to make one.
    expect(buildRequest("shorter", ctx, "", turns, true).system).not.toContain("agrees to a change you offered");
    expect(buildDocumentEdit(ctx, "Fix it", turns).prompt).toContain("<conversation>");
  });
});

describe("a replacement offered in an answer", () => {
  it("is split from what Claude said around it", () => {
    expect(splitReplacement("Just an answer.")).toEqual({ note: "Just an answer.", replacement: null, open: false });
    expect(splitReplacement("Tightened it.\n<replacement>\nNew text.\n</replacement>\n"))
      .toEqual({ note: "Tightened it.", replacement: "New text.", open: false });
    expect(splitReplacement("Here:<replacement>Half")).toEqual({ note: "Here:", replacement: null, open: true });
  });
});
