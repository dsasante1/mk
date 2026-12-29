// @vitest-environment jsdom
// Plain-text documents: how a file's kind is worked out, and what each part
// of the app does differently for a .txt file.
import { describe, expect, it } from "vitest";
import { runScopeHandlers } from "@codemirror/view";
import { buildDocumentEdit, buildRequest, contextFor, documentFile } from "./assist-text";
import confText from "../src-tauri/tauri.conf.json?raw";
import desktopText from "../mk.desktop?raw";
import { Editor, minimalChange } from "./editor";
import { headings, render, renderDoc, renderPlain } from "./markdown";
import { collect } from "./reader";
import { noRules } from "./speech-rules";
import { countWords, docKind, isLogPath, isTextPath } from "./text";
import type { Settings } from "./api";

describe("docKind", () => {
  it("reads .txt, .text and .log as plain text, anything else as Markdown", () => {
    expect(docKind("/notes/a.txt")).toBe("text");
    expect(docKind("C:\\notes\\A.TXT")).toBe("text");
    expect(docKind("/var/x.log")).toBe("text");
    expect(docKind("/a/b.text")).toBe("text");
    expect(docKind("/a/b.md")).toBe("markdown");
    expect(docKind("/a/README")).toBe("markdown");
    expect(docKind("/a/txt")).toBe("markdown");
    expect(docKind(null)).toBe("markdown");
    // `#` and `?` are part of a file's name, not a link's fragment or query.
    expect(docKind("/home/u/C#/todo #2.txt")).toBe("text");
    expect(docKind("/notes/why?.txt")).toBe("text");
    expect(isTextPath("/notes/a.txt.bak")).toBe(false);
  });
});

describe("renderPlain", () => {
  it("makes a paragraph per blank-line block, and stamps every line with its number", () => {
    const html = renderPlain("one\ntwo\n\n\nthree\n");
    expect(html).toBe(
      '<p class="plain" data-line="0"><span class="ln" data-line="0">one</span>\n<span class="ln" data-line="1">two</span></p>\n'
      + '<p class="plain" data-line="4"><span class="ln" data-line="4">three</span></p>\n',
    );
  });

  it("keeps Markdown and HTML as literal text", () => {
    const html = renderPlain("# not a heading\n*not italic* <b>x</b> & `y`\n");
    expect(html).not.toContain("<h1");
    expect(html).not.toContain("<em>");
    expect(html).not.toContain("<b>");
    expect(html).toContain("# not a heading");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt; &amp; `y`");
  });

  it("drops a CR left at a line's end, and renders nothing for an empty file", () => {
    expect(renderPlain("a\r\nb")).toBe('<p class="plain" data-line="0"><span class="ln" data-line="0">a</span>\n<span class="ln" data-line="1">b</span></p>\n');
    expect(renderPlain("")).toBe("");
    expect(renderPlain("\n  \n")).toBe("");
  });

  it("is what renderDoc gives a text document, and Markdown is unchanged", () => {
    expect(renderDoc("# T\n", "text")).toBe(renderPlain("# T\n"));
    expect(renderDoc("# T\n", "markdown")).toContain("<h1");
  });
});

describe("headings", () => {
  it("finds none in a text file", () => {
    const src = "# One\n\nTwo\n===\n";
    expect(headings(src)).toHaveLength(2);
    expect(headings(src, "text")).toEqual([]);
  });
});

describe("Ask Claude on a text file", () => {
  const SRC = "# Shopping\n\nBuy *milk* today.\n";
  const from = SRC.indexOf("milk");

  it("calls it plain text, not Markdown, and names no heading", () => {
    const ctx = contextFor(SRC, from, from + 4, "list.txt", undefined, "text");
    expect(ctx.heading).toBeNull();
    const ask = buildRequest("explain", ctx);
    expect(ask.system).toContain("plain-text document");
    expect(ask.system).not.toContain("Markdown document");
    const fix = buildRequest("fix", ctx);
    expect(fix.system).toContain("add no Markdown formatting");
    expect(fix.system).not.toContain("Keep its Markdown");
    const offered = buildRequest("ask", ctx, "make it formal", [], true);
    expect(offered.system).toContain("keep it plain text");
  });

  it("edits document.txt", () => {
    const ctx = contextFor(SRC, 0, 0, "list.txt", undefined, "text");
    const req = buildDocumentEdit(ctx, "fix typos");
    expect(req.system).toContain("document.txt");
    expect(req.system).not.toContain("document.md");
    expect(documentFile("text")).toBe("document.txt");
    expect(documentFile("markdown")).toBe("document.md");
  });

  it("leaves a Markdown request as it was", () => {
    const ctx = contextFor(SRC, from, from + 4, "list.md");
    expect(ctx.heading).toBe("Shopping");
    expect(buildRequest("fix", ctx).system).toContain("Keep its Markdown formatting.");
    expect(buildDocumentEdit(ctx, "x").system).toContain("document.md");
  });
});

describe("Editor.setKind", () => {
  // jsdom has no layout; CodeMirror measures text through these.
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  const settings = { editorFont: "", fontSize: 15, lineNumbers: false, wrap: true } as unknown as Settings;
  const press = (ed: Editor) => {
    const e = new KeyboardEvent("keydown", { key: "b", ctrlKey: true });
    return runScopeHandlers(ed.view, e, "editor");
  };

  it("drops the formatting keys for text and brings them back for Markdown", () => {
    const ed = new Editor(document.createElement("div"), settings, [], { onUpdate() {}, keys: [] });
    ed.load("word");
    ed.select(0, 4);
    expect(press(ed)).toBe(true);
    expect(ed.text()).toBe("**word**");

    ed.setKind("text");
    ed.select(0, 8);
    expect(press(ed)).toBe(false);
    expect(ed.text()).toBe("**word**");

    // A new document in the same editor keeps the kind it was given.
    ed.load("plain");
    ed.select(0, 5);
    expect(press(ed)).toBe(false);

    ed.setKind("markdown");
    expect(press(ed)).toBe(true);
    expect(ed.text()).toBe("**plain**");
    ed.view.destroy();
  });

  it("keeps the cursor on its text when the file changes above it on disk", () => {
    const ed = new Editor(document.createElement("div"), settings, [], { onUpdate() {}, keys: [] });
    ed.load("hello world");
    ed.select(6, 11);
    ed.replaceKeepingPlace("NEW LINE\nhello world");
    const r = ed.view.state.selection.main;
    expect(ed.view.state.sliceDoc(r.from, r.to)).toBe("world");
    ed.view.destroy();
  });

  it("never leaves an inverted selection when the change surrounds it", () => {
    const ed = new Editor(document.createElement("div"), settings, [], { onUpdate() {}, keys: [] });
    ed.load("alpha\nbeta\ngamma");
    ed.select(6, 10); // "beta", inside the span between two changed lines
    ed.replaceKeepingPlace("ALPHA\nbeta\nGAMMA");
    const r = ed.view.state.selection.main;
    expect(r.from).toBeLessThanOrEqual(r.to);
    // and the next edit works
    ed.view.dispatch(ed.view.state.replaceSelection("X"));
    expect(ed.text().startsWith("X") || ed.text().includes("X")).toBe(true);
    ed.view.destroy();
  });
});

describe("read-aloud lines in a plain-text file", () => {
  it("puts a sentence on the line it starts on, not its paragraph's first line", () => {
    // A log: no blank lines, so one paragraph for the whole file.
    const root = document.createElement("article");
    root.innerHTML = renderPlain("Started the job.\nLoaded ten files.\nFinished cleanly.\n");
    const lines = collect(root, noRules(), false).map((x) => x.line);
    expect(lines).toEqual([0, 1, 2]);
  });

  it("leaves a Markdown paragraph's sentences on its first line, as before", () => {
    const root = document.createElement("article");
    root.innerHTML = render("Intro.\n\nOne *two*.\nThree `four`.\n");
    expect(collect(root, noRules(), false).map((x) => x.line)).toEqual([0, 2, 2]);
  });
});

describe("read-aloud in a log", () => {
  it("reads each line on its own, punctuated or not", () => {
    const root = document.createElement("article");
    root.innerHTML = renderPlain("2026-12-29 10:00 started job\n[warn] disk at 91%\n2026-12-29 10:01 loaded ten files\n");
    const got = collect(root, noRules(), false);
    expect(got.map((x) => x.line)).toEqual([0, 1, 2]);
    expect(got[0].text).toBe("2026-12-29 10:00 started job");
  });

  it("reads on when prose wraps before a year", () => {
    const root = document.createElement("article");
    root.innerHTML = renderPlain("The treaty was signed in\n1648 and ended the war.\n");
    const got = collect(root, noRules(), false);
    expect(got.map((x) => x.line)).toEqual([0]);
  });

  it("keeps a hard-wrapped sentence whole, on the line it starts on", () => {
    const root = document.createElement("article");
    root.innerHTML = renderPlain("Intro here.\nThis sentence runs\nonto the next line. And\nanother one.\n");
    const got = collect(root, noRules(), false);
    expect(got.map((x) => [x.line, x.text.replace(/\s+/g, " ")])).toEqual([
      [0, "Intro here."],
      [1, "This sentence runs onto the next line."],
      [2, "And another one."],
    ]);
  });
});

describe("read-aloud in a .log file", () => {
  it("reads every line on its own: numbered, lowercase, stack frames", () => {
    const src = "1. open the file\n2. close it\nlevel=info msg=started\n\tat com.x.Main.run(Main.java:12)\n";
    const root = document.createElement("article");
    root.innerHTML = renderPlain(src, true);
    expect(collect(root, noRules(), false).map((x) => x.line)).toEqual([0, 1, 2, 3]);
    // The same text in a .txt keeps sentences across line breaks.
    const txt = document.createElement("article");
    txt.innerHTML = renderPlain(src);
    expect(collect(txt, noRules(), false).length).toBeLessThan(4);
  });

  it("is only .log files", () => {
    expect(isLogPath("/var/app.LOG")).toBe(true);
    expect(isLogPath("/notes/a.txt")).toBe(false);
    expect(isLogPath(null)).toBe(false);
    expect(renderDoc("x", "text", true)).toContain('class="plain by-line"');
    expect(renderDoc("x", "markdown", true)).not.toContain("by-line");
  });
});

describe("countWords", () => {
  it("counts a text file's backtick lines as words, not as an unclosed fence", () => {
    const src = "Pasted log:\n```\nalpha beta gamma\n";
    expect(countWords(src)).toBe(2);
    expect(countWords(src, "text")).toBe(5);
  });
});

describe("minimalChange (reload from disk)", () => {
  it("is only the appended tail when a log grows", () => {
    expect(minimalChange("a\nb\n", "a\nb\nc\n")).toEqual({ from: 4, to: 4, insert: "c\n" });
  });

  it("is null for the same text and covers an edit in the middle", () => {
    expect(minimalChange("same", "same")).toBeNull();
    expect(minimalChange("one two three", "one 2 three")).toEqual({ from: 4, to: 7, insert: "2" });
    expect(minimalChange("abc", "")).toEqual({ from: 0, to: 3, insert: "" });
  });

  it("never splits a surrogate pair", () => {
    // Same high surrogate, different low one: the whole emoji is replaced.
    const c = minimalChange("x😀y", "x😃y")!;
    expect(c.from).toBe(1);
    expect(c.insert).toBe("😃");
  });

  it("applied to the old text gives the new one", () => {
    const pairs = [["", "x"], ["x", ""], ["aaa", "aa"], ["abab", "ab"], ["log\n", "log\nlog\n"]];
    for (const [a, b] of pairs) {
      const c = minimalChange(a, b)!;
      expect(a.slice(0, c.from) + c.insert + a.slice(c.to)).toBe(b);
    }
  });
});

describe("OS registration", () => {
  // Tauri's Windows installer writes every association as the extension's
  // default program, whatever `rank` says (rank is macOS-only), and text/plain
  // in a desktop file offers mk for every script and CSV. mk claims only Markdown.
  it("registers no plain-text association in the installer", () => {
    const conf = JSON.parse(confText);
    const exts = conf.bundle.fileAssociations.flatMap((a: { ext: string[] }) => a.ext);
    expect(exts).not.toContain("txt");
    expect(conf.bundle.fileAssociations.map((a: { mimeType?: string }) => a.mimeType)).not.toContain("text/plain");
  });

  it("does not offer mk for text/plain on Linux", () => {
    const mime = /^MimeType=(.*)$/m.exec(desktopText)![1].split(";");
    expect(mime).not.toContain("text/plain");
    expect(mime).toContain("text/markdown");
  });
});
