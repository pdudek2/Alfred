import { Compartment, EditorState, RangeSet, RangeSetBuilder, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, GutterMarker, gutterLineClass, keymap, lineNumbers, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { tags } from "@lezer/highlight";
import type { LineChanges } from "../line-changes";
import { ghosttyVesperTerminalProfile as profile } from "../terminal-visual-profile";

export type CodeEditor = { setText(text: string): void; setChanges(changes: LineChanges | null): void; showLine(line: number): void; destroy(): void };

// The terminal's Vesper colours, so code beside it reads as the same screen.
const vesper = HighlightStyle.define([
  { tag: [tags.keyword, tags.operator, tags.punctuation, tags.bracket, tags.modifier, tags.tagName, tags.angleBracket], color: "#A0A0A0" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.attributeValue], color: "#99FFE4" },
  { tag: [tags.typeName, tags.className, tags.number, tags.bool, tags.atom, tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.function(tags.variableName))], color: "#FFC799" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "#8B8B8B" },
  { tag: tags.heading, color: "#FFC799", fontWeight: "600" },
  { tag: tags.link, color: "#99FFE4", textDecoration: "underline" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "#101010", color: "#FFFFFF", fontSize: `${profile.fontSize}px` },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: profile.fontFamily, lineHeight: "18px", paddingBottom: "24px" },
  ".cm-content": { caretColor: "#FFFFFF", padding: "6px 0" },
  ".cm-gutters": { backgroundColor: "#101010", color: "#7E7E86", border: "none", paddingLeft: "8px" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 18px 0 8px", fontVariantNumeric: "tabular-nums" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "rgba(255, 255, 255, 0.16)" },
  ".cm-searchMatch": { backgroundColor: "rgba(255, 199, 153, 0.22)" },
  ".cm-searchMatch-selected": { backgroundColor: "rgba(255, 199, 153, 0.45)" },
  ".cm-selectionMatch": { backgroundColor: "rgba(255, 255, 255, 0.08)" },
  ".cm-panels": { backgroundColor: "#0E0E10", color: "#F0F0F2", fontFamily: "inherit" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid rgba(255, 255, 255, 0.06)" },
  ".cm-search": { fontSize: "12px", padding: "6px 10px" },
  ".cm-search input, .cm-search button": { fontSize: "12px" },
  ".cm-textfield": { backgroundColor: "#151518", border: "1px solid rgba(255, 255, 255, 0.10)", borderRadius: "6px", color: "#F0F0F2" },
  ".cm-button": { backgroundImage: "none", backgroundColor: "#1C1C20", border: "0", borderRadius: "6px", color: "#C9C9CF" },
  // A line and its number tint alike; a hairline stands where lines went away.
  ".cm-changed-line": { backgroundColor: "color-mix(in oklab, #7FC79A 13%, transparent)" },
  ".cm-removed-above": { boxShadow: "inset 0 2px 0 color-mix(in oklab, #F28B82 85%, transparent)" },
  ".cm-removed-below": { boxShadow: "inset 0 -2px 0 color-mix(in oklab, #F28B82 85%, transparent)" },
}, { dark: true });

const setChanges = StateEffect.define<LineChanges | null>();

class LineClassMarker extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
}

type ChangeMarks = { lines: DecorationSet; gutter: RangeSet<GutterMarker> };

function changeMarks(doc: Text, changes: LineChanges | null): ChangeMarks {
  const classes = new Map<number, string[]>();
  const add = (line: number, name: string) => {
    if (line >= 1 && line <= doc.lines) classes.set(line, [...classes.get(line) ?? [], name]);
  };
  for (const line of changes?.changed ?? []) add(line, "cm-changed-line");
  for (const line of changes?.removedBefore ?? []) {
    if (line > doc.lines) add(doc.lines, "cm-removed-below");
    else add(line, "cm-removed-above");
  }
  const lines = new RangeSetBuilder<Decoration>();
  const gutter = new RangeSetBuilder<GutterMarker>();
  for (const line of [...classes.keys()].sort((x, y) => x - y)) {
    const name = classes.get(line)!.join(" ");
    const from = doc.line(line).from;
    lines.add(from, from, Decoration.line({ class: name }));
    gutter.add(from, from, new LineClassMarker(name));
  }
  return { lines: lines.finish(), gutter: gutter.finish() };
}

const changeMarksField = StateField.define<ChangeMarks>({
  create: () => ({ lines: Decoration.none, gutter: RangeSet.empty }),
  update(marks, transaction) {
    for (const effect of transaction.effects) if (effect.is(setChanges)) return changeMarks(transaction.state.doc, effect.value);
    return transaction.docChanged ? { lines: marks.lines.map(transaction.changes), gutter: marks.gutter.map(transaction.changes) } : marks;
  },
  provide: (field) => [EditorView.decorations.from(field, (marks) => marks.lines), gutterLineClass.from(field, (marks) => marks.gutter)],
});

/** A wrapped line's further rows start under its code, two columns in from its own indent. */
export function hangingIndent(lineText: string): number {
  return /^[ \t]*/.exec(lineText)![0].replace(/\t/g, "  ").length + 2;
}

function hangingIndents(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = view.state.doc.lineAt(pos);
      const hang = hangingIndent(line.text);
      // .cm-line keeps its own 6px left padding.
      builder.add(line.from, line.from, Decoration.line({ attributes: { style: `padding-left: calc(${hang}ch + 6px); text-indent: -${hang}ch` } }));
      pos = line.to + 1;
    }
  }
  return builder.finish();
}

const wrapWithHangingIndent = [
  EditorView.lineWrapping,
  ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = hangingIndents(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) this.decorations = hangingIndents(update.view);
    }
  }, { decorations: (plugin) => plugin.decorations }),
];

/** A read-only view of one file; its language loads by file name. */
export function createCodeEditor(parent: HTMLElement, filePath: string, text: string, onSelection: (text: string) => void): CodeEditor {
  const language = new Compartment();
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [
        // Read-only but focusable, so ⌘F and selection work.
        EditorState.readOnly.of(true),
        EditorView.updateListener.of(({ selectionSet, docChanged, state }) => {
          if (!selectionSet && !docChanged) return;
          const { from, to } = state.selection.main;
          onSelection(state.sliceDoc(from, to));
        }),
        // An explicit tab stop: axe and screen readers do not count a contenteditable as one.
        EditorView.contentAttributes.of({ "aria-label": `Code of ${filePath.split("/").at(-1)}`, "aria-readonly": "true", tabindex: "0" }),
        lineNumbers(),
        changeMarksField,
        wrapWithHangingIndent,
        search({ top: true }),
        highlightSelectionMatches(),
        keymap.of(searchKeymap),
        syntaxHighlighting(vesper),
        language.of([]),
        theme,
      ],
    }),
  });
  let destroyed = false;
  void LanguageDescription.matchFilename(languages, filePath)?.load().then((support) => {
    if (!destroyed) view.dispatch({ effects: language.reconfigure(support) });
  });
  return {
    setText(next) {
      if (next === view.state.doc.toString()) return;
      const { scrollTop, scrollLeft } = view.scrollDOM;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next }, selection: { anchor: 0 } });
      view.scrollDOM.scrollTop = scrollTop;
      view.scrollDOM.scrollLeft = scrollLeft;
    },
    setChanges(changes) {
      view.dispatch({ effects: setChanges.of(changes) });
    },
    showLine(line) {
      const { doc } = view.state;
      view.dispatch({ effects: EditorView.scrollIntoView(doc.line(Math.min(Math.max(line, 1), doc.lines)).from, { y: "center" }) });
    },
    destroy() {
      destroyed = true;
      view.destroy();
    },
  };
}
