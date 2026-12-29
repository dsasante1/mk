import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { mapSelection, mapSelectionThrough } from "./selection";
import { minimalChange } from "./editor";

/** Reload `doc` with `next` the way Editor.replaceKeepingPlace does; return the selected text. */
function reload(doc: string, next: string, sel: EditorSelection) {
  const state = EditorState.create({ doc, selection: sel, extensions: EditorState.allowMultipleSelections.of(true) });
  const change = minimalChange(doc, next)!;
  const changes = state.changes(change);
  const after = state.update({ changes, selection: mapSelectionThrough(state.selection, changes, change) }).state;
  return { after, text: after.sliceDoc(after.selection.main.from, after.selection.main.to), head: after.selection.main.head };
}

describe("mapSelectionThrough (reload from disk)", () => {
  it("does not pull a line inserted just above the selection into it", () => {
    const { text } = reload("A\nL\n", "A\nX\nL\n", EditorSelection.single(2, 4));
    expect(text).toBe("L\n");
  });

  it("collapses a range the change surrounds, and the next edit works", () => {
    const { after } = reload("alpha\nbeta\ngamma", "ALPHA\nbeta\nGAMMA", EditorSelection.single(6, 10));
    const r = after.selection.main;
    expect(r.empty).toBe(true);
    expect(() => after.update(after.replaceSelection("X"))).not.toThrow();
  });

  it("keeps a swallowed cursor at its offset rather than the change's start", () => {
    const { head } = reload("top\nmiddle line\nbottom", "TOP\nmiddle line\nBOTTOM", EditorSelection.single(8));
    expect(head).toBe(8);
  });

  it("leaves a cursor at the end of a growing log before the new lines", () => {
    const { head } = reload("one\n", "one\ntwo\n", EditorSelection.single(4));
    expect(head).toBe(4);
  });

  it("keeps a backward range backward", () => {
    const { after } = reload("x\nsel\n", "y\nx\nsel\n", EditorSelection.single(5, 2));
    const r = after.selection.main;
    expect([r.anchor, r.head]).toEqual([7, 4]);
  });
});

describe("mapSelection (split panes)", () => {
  it("never inverts a range a change surrounds", () => {
    const state = EditorState.create({ doc: "0123456789", selection: EditorSelection.single(4, 6) });
    const changes = state.changes({ from: 2, to: 8, insert: "abc" });
    const sel = mapSelection(state.selection, changes);
    expect(sel.main.from).toBeLessThanOrEqual(sel.main.to);
    const after = state.update({ changes, selection: sel }).state;
    expect(() => after.update(after.replaceSelection("X"))).not.toThrow();
  });

  it("keeps the goal column, as CodeMirror's mapping does", () => {
    const state = EditorState.create({ doc: "0123456789\nabcdefghij", selection: EditorSelection.create([EditorSelection.cursor(15, 0, undefined, 7)]) });
    const changes = state.changes({ from: 0, to: 0, insert: "x" });
    expect(mapSelection(state.selection, changes).main.goalColumn).toBe(7);
  });

  it("maps a range clear of the change as CodeMirror would", () => {
    const state = EditorState.create({ doc: "0123456789", selection: EditorSelection.single(6, 8) });
    const changes = state.changes({ from: 0, to: 2, insert: "" });
    expect(mapSelection(state.selection, changes).main).toMatchObject({ from: 4, to: 6 });
  });
});
