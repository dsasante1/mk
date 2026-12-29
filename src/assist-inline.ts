// Claude's suggested edits, shown where they would go: the text they replace
// struck through, the new text after it, and Accept / Reject beside it.
//
// The suggestions live in the editor's state, so CodeMirror maps them through
// every edit. One whose text is edited before it is accepted is dropped: it is
// about words that are no longer there. Nothing here changes the document;
// the panel (`assist.ts`) does that, as one transaction, when Accept is
// clicked, and the buttons only tell it which one.

import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";

export interface Proposal {
  id: number;
  /** The text it replaces, `from`–`to` in the current document. */
  from: number;
  to: number;
  original: string;
  insert: string;
}

/** Show these suggestions; positions are in the document as of the transaction that carries this. */
export const addProposals = StateEffect.define<Proposal[]>();
/** Take these suggestions away (accepted, rejected or forgotten); null takes all of them. */
export const dropProposals = StateEffect.define<number[] | null>();

export const proposalField = StateField.define<readonly Proposal[]>({
  create: () => [],
  update(items, tr) {
    for (const e of tr.effects) {
      if (!e.is(dropProposals)) continue;
      const gone = e.value;
      items = gone === null ? [] : items.filter((p) => !gone.includes(p.id));
    }
    if (tr.docChanged && items.length) {
      const kept: Proposal[] = [];
      for (const p of items) {
        // Its text was edited: what it would replace is not what Claude saw.
        if (tr.changes.touchesRange(p.from, p.to)) continue;
        const from = tr.changes.mapPos(p.from, p.from === p.to ? -1 : 1);
        kept.push({ ...p, from, to: p.from === p.to ? from : tr.changes.mapPos(p.to, -1) });
      }
      items = kept;
    }
    for (const e of tr.effects) if (e.is(addProposals)) items = [...items, ...e.value].sort((a, b) => a.from - b.from);
    return items;
  },
});

/** The suggestions in `state`; none when the field is not installed. */
export function proposals(state: EditorState): readonly Proposal[] {
  return state.field(proposalField, false) ?? [];
}

type Handler = (id: number, accept: boolean) => void;
let handler: Handler = () => {};

/** Who the Accept and Reject buttons report to (the panel). */
export function onProposalAction(fn: Handler) { handler = fn; }

/** Accept / Reject buttons; the mousedown is kept from moving the editor's cursor. */
export function proposalButtons(id: number, cls: string): HTMLElement {
  const box = document.createElement("span");
  box.className = cls;
  for (const [label, accept, tip] of [["Accept", true, "Put this in the document"], ["Reject", false, "Leave the text as it is"]] as const) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = tip;
    if (accept) b.className = "primary";
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); handler(id, accept); };
    box.append(b);
  }
  return box;
}

class InsertWidget extends WidgetType {
  constructor(readonly p: Proposal) { super(); }
  eq(other: InsertWidget) { return other.p.id === this.p.id && other.p.insert === this.p.insert; }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-as-proposal";
    if (this.p.insert) {
      // As text: the model's output is never rendered as markup here.
      const ins = document.createElement("span");
      ins.className = "cm-as-ins";
      ins.textContent = this.p.insert;
      wrap.append(ins);
    }
    wrap.append(proposalButtons(this.p.id, "cm-as-acts"));
    return wrap;
  }
  ignoreEvent() { return true; }
}

const struck = Decoration.mark({ class: "cm-as-del" });

function decorate(items: readonly Proposal[]): DecorationSet {
  const out: Range<Decoration>[] = [];
  for (const p of items) {
    if (p.to > p.from) out.push(struck.range(p.from, p.to));
    out.push(Decoration.widget({ widget: new InsertWidget(p), side: 1 }).range(p.to));
  }
  return Decoration.set(out, true);
}

/** The field and its decorations: install in the main editor. */
export const proposalsExtension: Extension = [
  proposalField,
  EditorView.decorations.from(proposalField, decorate),
];
