// The changes between the document as it was sent to Claude and the copy it
// handed back, as whole-line hunks the panel can show and apply one by one.
//
// Myers' O(ND) diff over lines, after the lines the two share at either end are
// set aside (an edit usually touches a few places in a long document). Past
// `MAX_D` differing lines, the middle is given as one hunk instead: the review
// is then "replace this part", which is still right, and the work stays small.

export interface Hunk {
  /** Where the hunk starts and ends in the original, in characters. */
  from: number;
  to: number;
  /** The original text it replaces (`from`–`to`). */
  removed: string;
  /** What goes there instead. */
  insert: string;
  /** The first line it touches in the original, counted from 0. */
  line: number;
}

const MAX_D = 2000;

/** Lines, each with its own line break; "" has none. */
export function splitLines(s: string): string[] {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const nl = s.indexOf("\n", at);
    if (nl === -1) break;
    out.push(s.slice(at, nl + 1));
    at = nl + 1;
  }
  if (at < s.length) out.push(s.slice(at));
  return out;
}

/** Pairs of equal lines (index in a, index in b), in order: a longest common subsequence. */
function matches(a: string[], b: string[]): [number, number][] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds v for k in [-(d-1), d-1], as it was before step d.
  const trace: Int32Array[] = [];
  for (let d = 0; d <= Math.min(max, MAX_D); d++) {
    trace.push(d === 0 ? new Int32Array(0) : v.slice(off - (d - 1), off + d));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(a, b, trace, d);
    }
  }
  return null;
}

function backtrack(a: string[], b: string[], trace: Int32Array[], dEnd: number): [number, number][] {
  const out: [number, number][] = [];
  let x = a.length;
  let y = b.length;
  for (let d = dEnd; d > 0; d--) {
    const prev = trace[d];
    const at = (k: number) => prev[k + (d - 1)];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    // The snake after the step: equal lines.
    const sx = prevK === k + 1 ? prevX : prevX + 1;
    while (x > sx) { x--; y--; out.push([x, y]); }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) { x--; y--; out.push([x, y]); }
  return out.reverse();
}

/** The hunks that turn `a` into `b`, in order and not overlapping. */
export function lineHunks(a: string, b: string): Hunk[] {
  if (a === b) return [];
  const la = splitLines(a);
  const lb = splitLines(b);
  const starts = [0];
  for (const l of la) starts.push(starts[starts.length - 1] + l.length);

  let pre = 0;
  while (pre < la.length && pre < lb.length && la[pre] === lb[pre]) pre++;
  let suf = 0;
  while (suf < la.length - pre && suf < lb.length - pre && la[la.length - 1 - suf] === lb[lb.length - 1 - suf]) suf++;
  const ma = la.slice(pre, la.length - suf);
  const mb = lb.slice(pre, lb.length - suf);

  const pairs = matches(ma, mb) ?? [];
  const hunks: Hunk[] = [];
  let ia = 0;
  let ib = 0;
  for (const [pa, pb] of [...pairs, [ma.length, mb.length] as [number, number]]) {
    if (pa > ia || pb > ib) {
      const from = starts[pre + ia];
      const to = starts[pre + pa];
      hunks.push({ from, to, removed: a.slice(from, to), insert: mb.slice(ib, pb).join(""), line: pre + ia });
    }
    ia = pa + 1;
    ib = pb + 1;
  }
  return hunks;
}

/** `a` with the given hunks (from `lineHunks(a, …)`) applied. */
export function applyHunks(a: string, hunks: readonly Hunk[]): string {
  let out = "";
  let at = 0;
  for (const h of hunks) {
    out += a.slice(at, h.from) + h.insert;
    at = h.to;
  }
  return out + a.slice(at);
}
