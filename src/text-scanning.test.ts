// Pins what the text-scanning code produces, so that rewriting its regular
// expressions (SonarQube S8786: super-linear backtracking) cannot change how
// a document is read aloud, linked or labelled. The snapshot was recorded
// with the regexes as they were; a rewrite must reproduce it exactly.
//
// The "stays fast" tests feed each scanner the input that made the old
// regex backtrack, and fail if it takes quadratic time.

import { describe, expect, it } from "vitest";
import { ruleLabel } from "./grammar";
import { noRules, speakable, tidy } from "./speech-rules";
import { punctuationBoundaries, sentences } from "./speech-text";
import { isMarkdownPath, resolvePath, slugify } from "./text";

const SPOKEN = [
  "A → B", "A→B", "→ starts here", "ends here →", "x. → y", "a , → b", "a ⇒ b ⟶ c", "from ← to",
  "x ≤ 5 and y ≥ 3", "a≠b", "a  ≠  b", "one • two · three", "•lead", "Tom & Jerry", "AT&T", "a &b",
  "yes – no — maybe", "a–b", "a — b — c", "( , )", "(; text)", "(text ,)", "a ( ) b", "a  ( : )  .",
  "Wait , what ?", "end.. here", "so... on", "x....", ", leading", ";: leading", "( spaced )",
  "a,,, b", "done. , next", "e.g. this", "i.e., that", "etc.", "etc. more", "A vs. B", "A vs B",
  "3 × 4", "~5 km", "≈ 10", "US$5m", "$ 3,000 bn", "£2k", "€1.5", "lender/borrower", "agreement / end",
  "Call SSNIT → ECOWAS & AU", "a\t→\nb", "  many   spaces  ", "( a ( , ) b )", "tab\t,\tcomma",
  "→ → →", "– leading dash", "a — ", "?!", "", "   ",
];

const SENTENCES = [
  "One. Two! Three? Four… Five.", "He said \"Stop.\" Then left.", "Mr. Mensah v. Mensah held so. Next.",
  "P.S. Investment Ltd won. L.C.B. Gower wrote.", "(See note.) After.", "e.g. this. That.",
  "Ends with dots... Next one.", "No space.Next", "Quote.” Next ‘one’.) And.", "x . y. z",
  "A.\n\nB.", "Trailing space.   ", "?!. Odd.", "“Mr.” said. Done.", "[a.] b.", "a.” ” b.",
];

const BOUNDARY = [
  "One. Two", "a.. b", "a.x. b", "Hi!\" Then", "x.)] y", "x.” ‘y", "…  z", "no stop here", "end.", ". . .",
  "a.\n\tb", "a.)", "?!?  ok",
];

const RULES = ["PronounVerbAgreement", "AnA", "HTMLParser", "ABCDef", "AAbBCc", "ABcDEf", "lower", "A", "XMLHttpRequest", "SpellCheck", "ID"];

const SLUGS = ["Hello World", "<b>Bold</b> text", "a < b > c", "<<x>", "<unclosed", "x<y", "Ünïcödé & más", "  trim me  ", "tabs\there", "<a><b>", "<>empty", "5 > 3 < 4"];

const PATHS = [
  "a.md", "a.md?x=1", "a.md#top", "a.txt#x.md", "dir/a.markdown", "A.MD", "a.md\n?x", "a?b\nc.md", "a#b\rc.md",
  "a.md\u2028#x", "noext", "a.mdx", "q?.md", "#hash.md",
];

const RESOLVE: [string, string][] = [
  ["/docs", "a.md?x#y"], ["/docs", "../b.md#top"], ["/docs", "c?d\ne.md"], ["C:\\notes", "x.md#h"], ["/docs", "%E2%9C%93.md?q"],
];

describe("text scanning keeps its output", () => {
  it("speakable and tidy", () => {
    const r = noRules();
    const spelled = { ...noRules(), spellAcronyms: true };
    expect(SPOKEN.map((t) => [t, speakable(t, r), speakable(t, spelled, "heading"), tidy(t)])).toMatchSnapshot();
  });

  it("sentences and their boundaries", () => {
    const abbr = noRules().abbreviations;
    const pieces = (t: string) => sentences(t, abbr).map((p) => t.slice(p.from, p.to));
    expect(SENTENCES.map((t) => [t, pieces(t)])).toMatchSnapshot();
    expect([...SENTENCES, ...BOUNDARY].map((t) => [t, punctuationBoundaries(t)])).toMatchSnapshot();
  });

  it("rule labels, slugs and paths", () => {
    expect(RULES.map((r) => [r, ruleLabel(r)])).toMatchSnapshot();
    expect(SLUGS.map((s) => [s, slugify(s)])).toMatchSnapshot();
    expect(PATHS.map((p) => [p, isMarkdownPath(p)])).toMatchSnapshot();
    expect(RESOLVE.map(([d, r]) => [d, r, resolvePath(d, r)])).toMatchSnapshot();
  });
});

/** Fails if `f` takes longer than a linear scan should: these take a few ms now, and took 1–6 s before. */
function fast(f: () => unknown, ms = 500) {
  const t = performance.now();
  f();
  expect(performance.now() - t).toBeLessThan(ms);
}

describe("text scanning stays fast on hostile input", () => {
  const N = 40_000;
  const spaces = " ".repeat(N);
  it("speakable on long runs of spaces", () => fast(() => speakable(`a${spaces}b${spaces},`, noRules())));
  it("tidy on long runs of spaces", () => fast(() => tidy(`a${spaces}b`)));
  it("sentence boundaries on a run of stops", () => fast(() => punctuationBoundaries(".".repeat(N) + "x")));
  it("sentences on a long word that ends in no full stop", () => fast(() => sentences("a.".repeat(N / 2) + "? b", noRules().abbreviations)));
  it("slugs on unclosed tags", () => fast(() => slugify("<".repeat(N))));
  it("rule labels on long capitals", () => fast(() => ruleLabel("A".repeat(N))));
  it("paths with many query marks", () => fast(() => isMarkdownPath("?".repeat(N) + "\n")));
});
