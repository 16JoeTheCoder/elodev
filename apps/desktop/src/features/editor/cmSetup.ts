import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { autocompletion } from "@codemirror/autocomplete";
import { python } from "@codemirror/lang-python";
import { tags as t } from "@lezer/highlight";
import { pythonCompletionSource } from "./localAutocomplete";
import { fimExtension } from "./fimClient";

const mix = (token: string, pct: number, other = "var(--text)") => `color-mix(in srgb, var(${token}) ${pct}%, ${other})`;

const KEYWORD = mix("--violet", 55);
const FUNC = mix("--cobalt", 62);
const STRING = mix("--pass", 72);
const NUMBER = "var(--warn)";
const TYPE = mix("--warn", 55);
const PROPERTY = mix("--cobalt", 35);

/** Obsidian editor chrome: void canvas, card gutters, cobalt caret & selection. */
export const obsidianTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      color: "var(--text)",
      backgroundColor: "var(--void)",
      fontSize: "13.5px",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: "var(--font-mono)",
      lineHeight: "1.65",
      fontVariantLigatures: "contextual",
    },
    ".cm-content": { caretColor: "var(--cobalt)", padding: "var(--space-3) 0" },
    ".cm-line": { padding: "0 var(--space-4) 0 var(--space-2)" },
    ".cm-cursor, .cm-dropCursor": { borderLeft: "2px solid var(--cobalt)" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      { backgroundColor: mix("--cobalt", 32, "transparent") },
    ".cm-selectionMatch": { backgroundColor: mix("--violet", 22, "transparent") },
    ".cm-activeLine": { backgroundColor: mix("--elevated", 70, "transparent") },
    ".cm-gutters": {
      backgroundColor: "var(--card)",
      color: "var(--text-dim)",
      border: "none",
      borderRight: "1px solid var(--hairline)",
    },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 var(--space-2) 0 var(--space-3)", minWidth: "36px" },
    ".cm-activeLineGutter": { backgroundColor: "var(--elevated)", color: "var(--text-muted)" },
    ".cm-foldGutter .cm-gutterElement": { color: "var(--text-dim)", cursor: "pointer" },
    ".cm-foldPlaceholder": {
      backgroundColor: "var(--elevated)",
      border: "1px solid var(--hairline)",
      color: "var(--text-muted)",
    },
    "&.cm-focused .cm-matchingBracket": {
      backgroundColor: mix("--cobalt", 22, "transparent"),
      outline: `1px solid ${mix("--cobalt", 60, "transparent")}`,
    },
    "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: mix("--fail", 25, "transparent") },
    ".cm-searchMatch": {
      backgroundColor: mix("--warn", 22, "transparent"),
      outline: `1px solid ${mix("--warn", 45, "transparent")}`,
    },
    ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: mix("--warn", 40, "transparent") },
    ".cm-panels": {
      backgroundColor: "var(--card)",
      color: "var(--text)",
      fontFamily: "var(--font-sans)",
    },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--hairline)" },
    ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--hairline)" },
    ".cm-panel.cm-search": { padding: "var(--space-2) var(--space-3)" },
    ".cm-panel.cm-search label": { color: "var(--text-muted)", fontSize: "12px" },
    ".cm-textfield": {
      backgroundColor: "var(--elevated)",
      border: "1px solid var(--hairline-strong)",
      borderRadius: "6px",
      color: "var(--text)",
      fontFamily: "var(--font-mono)",
      fontSize: "12px",
      padding: "3px 8px",
    },
    ".cm-textfield:focus": { outline: "none", borderColor: "var(--cobalt)" },
    ".cm-button": {
      backgroundImage: "none",
      backgroundColor: "var(--elevated)",
      border: "1px solid var(--hairline-strong)",
      borderRadius: "6px",
      color: "var(--text-muted)",
      fontSize: "12px",
    },
    ".cm-button:hover": { color: "var(--text)", borderColor: "var(--cobalt)" },
    ".cm-panel button[name=close]": { color: "var(--text-muted)" },
    ".cm-tooltip": {
      backgroundColor: "var(--elevated)",
      border: "1px solid var(--hairline-strong)",
      borderRadius: "var(--radius-control)",
      boxShadow: "0 16px 40px -12px rgba(0, 0, 0, 0.85)",
      color: "var(--text)",
      overflow: "hidden",
    },
    ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-mono)", fontSize: "12.5px", maxHeight: "16em" },
    ".cm-tooltip-autocomplete > ul > li": { padding: "2px 10px 2px 6px", lineHeight: "1.6" },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: mix("--cobalt", 30, "transparent"),
      color: "var(--text)",
    },
    ".cm-completionIcon": { color: "var(--text-dim)", opacity: "1" },
    ".cm-completionLabel": { color: "var(--text)" },
    ".cm-completionMatchedText": { color: FUNC, textDecoration: "none", fontWeight: "700" },
    ".cm-completionDetail": { color: "var(--text-dim)", fontStyle: "normal", marginLeft: "1em" },
    ".cm-completionInfo": {
      backgroundColor: "var(--elevated)",
      border: "1px solid var(--hairline-strong)",
      color: "var(--text-muted)",
    },
    ".cm-fim-ghost": {
      color: "var(--text-dim)",
      fontStyle: "italic",
      opacity: "0.85",
      pointerEvents: "none",
      whiteSpace: "pre",
    },
    ".cm-fim-ghost-block": {
      color: "var(--text-dim)",
      fontStyle: "italic",
      opacity: "0.85",
      pointerEvents: "none",
      whiteSpace: "pre",
      fontFamily: "var(--font-mono)",
      padding: "0 var(--space-4) 0 var(--space-2)",
    },
  },
  { dark: true },
);

/** Token-derived syntax palette tuned for contrast on the void background. */
export const obsidianHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword], color: KEYWORD },
  { tag: [t.self, t.special(t.variableName)], color: KEYWORD, fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName))], color: FUNC },
  { tag: t.definition(t.function(t.variableName)), color: FUNC, fontWeight: "600" },
  { tag: [t.className, t.typeName, t.definition(t.className)], color: TYPE },
  { tag: [t.string, t.special(t.string), t.docString], color: STRING },
  { tag: [t.escape, t.regexp], color: mix("--pass", 50) },
  { tag: [t.number, t.bool, t.null, t.atom], color: NUMBER },
  { tag: [t.propertyName, t.attributeName], color: PROPERTY },
  { tag: [t.meta, t.annotation], color: TYPE },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--text-dim)", fontStyle: "italic" },
  { tag: [t.operator, t.compareOperator, t.arithmeticOperator, t.logicOperator, t.updateOperator], color: "var(--text-muted)" },
  { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.squareBracket, t.brace], color: "var(--text-muted)" },
  { tag: t.variableName, color: "var(--text)" },
  { tag: t.invalid, color: "var(--fail)", textDecoration: "underline wavy" },
]);

export interface EditorExtensionOptions {
  onRun: () => void;
  fimEnabled: () => boolean;
}

/**
 * Full Python editor stack. basicSetup supplies history, indentOnInput,
 * bracket matching, closeBrackets, line numbers, active line, fold gutter and
 * the search keymap; this layers the obsidian theme, jedi completion, FIM
 * ghost text, Tab indentation and a top-precedence Ctrl/Cmd+Enter run binding.
 */
export function createEditorExtensions(opts: EditorExtensionOptions): Extension[] {
  const run = () => {
    opts.onRun();
    return true;
  };
  return [
    Prec.highest(
      keymap.of([
        { key: "Mod-Enter", run, preventDefault: true },
        { key: "Ctrl-Enter", run, preventDefault: true },
      ]),
    ),
    basicSetup,
    python(),
    EditorState.tabSize.of(4),
    indentUnit.of("    "),
    autocompletion({
      override: [pythonCompletionSource],
      activateOnTyping: true,
      activateOnTypingDelay: 120,
      maxRenderedOptions: 60,
      icons: true,
    }),
    fimExtension(opts.fimEnabled),
    keymap.of([indentWithTab]),
    obsidianTheme,
    syntaxHighlighting(obsidianHighlight),
    EditorView.contentAttributes.of({ "aria-label": "Python solution editor", spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
  ];
}
