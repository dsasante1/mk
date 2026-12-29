// Mapping a selection through changes made elsewhere — by another pane, or by
// another program changing the file on disk.
//
// CodeMirror's own `SelectionRange.map` maps a range's start forward and its
// end backward, so a range lying inside a replaced span comes out with
// from > to; the next edit at it throws "Invalid change range". These never
// produce one.

import { EditorSelection, type ChangeDesc, type SelectionRange } from "@codemirror/state";

/**
 * One range: CodeMirror's own mapping (which keeps the goal column, the
 * cursor's side and its bidi level), except where that would invert the range
 * — then a cursor — or where `cursor` puts a cursor somewhere else.
 */
function mapRange(r: SelectionRange, changes: ChangeDesc, cursor: (pos: number) => number): SelectionRange {
  const m = r.map(changes);
  if (r.empty || m.from > m.to) {
    const p = cursor(r.head);
    return r.empty && m.head === p ? m : EditorSelection.cursor(p, r.assoc, r.bidiLevel ?? undefined, r.goalColumn);
  }
  return m;
}

/** The selection after `changes`, with no inverted range. */
export function mapSelection(sel: EditorSelection, changes: ChangeDesc): EditorSelection {
  return EditorSelection.create(sel.ranges.map((r) => mapRange(r, changes, (p) => changes.mapPos(p, -1))), sel.mainIndex);
}

/**
 * The same for one known change, as a reload from disk makes. A cursor the
 * change swallowed keeps its offset (clamped to the new text) rather than
 * jumping to where the change starts, and a range that overlaps the change is
 * collapsed: what it covered is not what the user selected any more.
 */
export function mapSelectionThrough(
  sel: EditorSelection, changes: ChangeDesc, change: { from: number; to: number; insert: string },
): EditorSelection {
  const end = change.from + change.insert.length;
  const cursor = (p: number) => (p > change.from && p < change.to ? Math.min(p, end) : changes.mapPos(p, -1));
  return EditorSelection.create(sel.ranges.map((r) => {
    const overlaps = !r.empty && r.from < change.to && r.to > change.from;
    return overlaps ? EditorSelection.cursor(cursor(r.head)) : mapRange(r, changes, cursor);
  }), sel.mainIndex);
}
