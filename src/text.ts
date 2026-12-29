// Pure helpers over text and paths. Nothing here touches the DOM or Tauri,
// which is what lets `text.test.ts` pin them down.

export type Eol = "\n" | "\r\n";

/**
 * The file's line ending, by majority. CodeMirror normalises everything to
 * `\n` in memory, so without remembering this a Windows file would silently
 * become a Unix one on its first save — a diff touching every line for an
 * edit to one.
 */
export function detectEol(text: string): Eol {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

export function withEol(text: string, eol: Eol): string {
  return eol === "\n" ? text : text.replace(/\r?\n/g, "\r\n");
}

const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu;

/**
 * Words of prose. Fenced code is left out: a README's install block is not
 * something anyone reads at 230 words a minute, and counting it makes the
 * reading time a lie for exactly the documents that have one.
 */
export function countWords(md: string, kind: DocKind = "markdown"): number {
  let n = 0;
  let fence: string | null = null;
  for (const line of md.split("\n")) {
    // A text file has no code fences: ``` there is just characters.
    const m = kind === "markdown" ? /^\s{0,3}(`{3,}|~{3,})/.exec(line) : null;
    if (m) {
      if (fence === null) { fence = m[1]; continue; }
      if (m[1][0] === fence[0] && m[1].length >= fence.length) { fence = null; continue; }
    }
    if (fence !== null) continue;
    n += (line.match(WORD) ?? []).length;
  }
  return n;
}

export function readingMinutes(words: number): number {
  return words === 0 ? 0 : Math.max(1, Math.round(words / 230));
}

const TASK = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+\[)([ xX])(\])/;

/**
 * The edit that flips a task checkbox on one line, or null if the line holds
 * no task. Returned as an offset into the line so the caller can make it a
 * single CodeMirror change — one undo step, not a rewrite of the line.
 */
export function toggleTask(line: string): { offset: number; insert: string } | null {
  const m = TASK.exec(line);
  if (!m) return null;
  return { offset: m[1].length, insert: m[2] === " " ? "x" : " " };
}

// ---- paths ----

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function dirName(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (i < 0) return ".";
  return i === 0 ? path.slice(0, 1) : path.slice(0, i);
}

/** `~/…` for anything under the home directory, for the title bar. */
export function tildify(path: string, home: string | null): string {
  if (!home) return path;
  const sep = home.includes("\\") ? "\\" : "/";
  if (path === home || path.startsWith(home + sep)) return "~" + path.slice(home.length);
  return path;
}

/** A link target that leaves the document: a scheme, or protocol-relative. */
export function isExternal(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//");
}

/**
 * Resolve a relative link from a document's folder. Percent-escapes are
 * decoded, since `my%20notes.md` names a file with a space in it, and
 * `?query` / `#fragment` are the caller's business, not part of the path.
 * `dir` is absolute: a document always has an absolute path by the time it
 * has links worth following. On Windows that is `C:\…` or `\\server\…`,
 * and the result keeps the drive and uses backslashes; a link written with
 * `/` resolves the same either way.
 */
export function resolvePath(dir: string, rel: string): string {
  let target = beforeQuery(rel);
  try { target = decodeURIComponent(target); } catch { /* keep it raw */ }
  const win = /^[a-z]:[\\/]/i.exec(dir)?.[0].slice(0, 2) ?? (dir.startsWith("\\\\") ? "\\" : null);
  if (win === null) {
    const full = target.startsWith("/") ? target : `${dir}/${target}`;
    return "/" + normalise(full.split("/")).join("/");
  }
  // A drive-absolute target replaces `dir`; a rooted one (`/x`) keeps its drive.
  const drive = /^[a-z]:[\\/]/i.exec(target)?.[0].slice(0, 2);
  const root = drive ?? win;
  const rest = drive ? target.slice(2) : /^[\\/]/.test(target) ? target : `${dir.slice(win.length)}\\${target}`;
  return `${root}\\${normalise(rest.split(/[\\/]/)).join("\\")}`;
}

function normalise(segs: string[]): string[] {
  const parts: string[] = [];
  for (const seg of segs) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts;
}

export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdown|mkd|mkdn|mdx)$/i.test(beforeQuery(path));
}

/**
 * A file path, not a link: `#` and `?` are ordinary characters in a file's
 * name (`todo #2.txt`), so nothing is cut. Link targets have lost their
 * fragment and query in `resolvePath` before they get here.
 */
export function isTextPath(path: string): boolean {
  return /\.(txt|text|log)$/i.test(path);
}

/**
 * How a document is read: as Markdown, or as plain text, where `#`, `*` and
 * `<tag>` are just characters. Worked out from the name every time, so Save As
 * to `notes.txt` makes an Untitled tab plain text. Anything that is not
 * plainly a text file, Untitled included, stays Markdown.
 */
export type DocKind = "markdown" | "text";

/**
 * A log: plain text read aloud a line at a time, since a log line is a record
 * whether or not it ends in a full stop. Only read-aloud and the preview's
 * markup differ from any other text file.
 */
export function isLogPath(path: string | null): boolean {
  return !!path && /\.log$/i.test(path);
}

export function docKind(path: string | null): DocKind {
  return path && isTextPath(path) ? "text" : "markdown";
}

/** GitHub's heading anchor: lower-cased, punctuation dropped, spaces to dashes. */
export function slugify(text: string): string {
  return withoutTags(text.trim().toLowerCase())
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

// These scan by hand where a regular expression would backtrack: each was
// quadratic on long hostile input (SonarQube S8786), and a document is
// hostile input. Each returns exactly what the regex it replaced did;
// text-scanning.test.ts pins that.

const LINE_END = /[\n\r\u2028\u2029]/;

/**
 * `s` without its query or fragment: cut at the first `?` or `#` on the last
 * line. Was `s.replace(/[?#].*$/, "")`, whose `.` stops at a line end, so a
 * `?` with a line end after it is kept.
 */
export function beforeQuery(s: string): string {
  let lastLine = 0;
  for (let i = s.length - 1; i >= 0; i--) if (LINE_END.test(s[i])) { lastLine = i + 1; break; }
  for (let i = lastLine; i < s.length; i++) if (s[i] === "?" || s[i] === "#") return s.slice(0, i);
  return s;
}

/** `s` with each `<…>` removed; a `<` that is never closed stays. Was `/<[^>]*>/g`. */
export function withoutTags(s: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const open = s.indexOf("<", at);
    if (open < 0) break;
    const close = s.indexOf(">", open);
    if (close < 0) break;
    out += s.slice(at, open);
    at = close + 1;
  }
  return out + s.slice(at);
}

/** `s` without any run of `chars` at its end. Was `s.replace(/[.:]+$/, "")` and the like. */
export function trimEndOf(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1])) end--;
  return s.slice(0, end);
}

/**
 * Whether a file name has an extension: a `.` with something after it and no
 * folder separator. Was `/\.[^/\\]+$/.test(name)`.
 */
export function hasExtension(name: string): boolean {
  const lastSep = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  return name.slice(lastSep + 1, -1).includes(".");
}
