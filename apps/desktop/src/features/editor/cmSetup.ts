import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { Annotation, Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { autocompletion } from "@codemirror/autocomplete";
import { python } from "@codemirror/lang-python";
import { tags as t } from "@lezer/highlight";
import type { ThemeMode, UserPreferences } from "@elodev/contracts";
import { createPythonCompletionSource } from "./localAutocomplete";
import { fimExtension } from "./fimClient";

const mix = (token: string, pct: number, other: string) => `color-mix(in srgb, var(${token}) ${pct}%, ${other})`;

/** Editor chrome. Colours come from tokens.css; `dark` only picks CodeMirror's own base styles. */
const CHROME: Parameters<typeof EditorView.theme>[0] = {
  "&": {
    height: "100%",
    color: "var(--text)",
    backgroundColor: "var(--void)",
    },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.65",
    // Beginners should see the characters they have to type: >= and ==, not one glyph.
    fontVariantLigatures: "none",
  },
  ".cm-content": { caretColor: "var(--cobalt)", padding: "var(--space-3) 0" },
  ".cm-line": { padding: "0 var(--space-4) 0 var(--space-2)" },
  ".cm-cursor, .cm-dropCursor": { borderLeft: "2px solid var(--cobalt)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: mix("--cobalt", 32, "transparent") },
  ".cm-selectionMatch": { backgroundColor: mix("--violet", 22, "transparent") },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-gutters": {
    backgroundColor: "var(--void)",
    color: mix("--text-dim", 70, "var(--void)"),
    border: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 var(--space-2) 0 var(--space-3)", minWidth: "36px" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text)" },
  ".cm-foldGutter .cm-gutterElement": { color: "var(--text-dim)", cursor: "pointer", opacity: "0" },
  ".cm-gutters:hover .cm-foldGutter .cm-gutterElement": { opacity: "1" },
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
    boxShadow: "0 16px 40px -12px var(--shadow-pop)",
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
  ".cm-completionMatchedText": { color: "var(--syn-function)", textDecoration: "none", fontWeight: "700" },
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
};

/** Every colour is a --syn-* token, checked for contrast on each theme's own background. */
const SYNTAX: Parameters<typeof HighlightStyle.define>[0] = [
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword], color: "var(--syn-keyword)" },
  { tag: [t.self, t.special(t.variableName)], color: "var(--syn-keyword)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName))], color: "var(--syn-function)" },
  { tag: t.definition(t.function(t.variableName)), color: "var(--syn-function)", fontWeight: "600" },
  { tag: [t.className, t.typeName, t.definition(t.className), t.meta, t.annotation], color: "var(--syn-type)" },
  { tag: [t.string, t.special(t.string), t.docString, t.escape, t.regexp], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--syn-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [t.operator, t.compareOperator, t.arithmeticOperator, t.logicOperator, t.updateOperator], color: "var(--syn-operator)" },
  { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.squareBracket, t.brace], color: "var(--syn-operator)" },
  { tag: [t.variableName, t.propertyName, t.attributeName], color: "var(--syn-variable)" },
  { tag: t.invalid, color: "var(--fail)", textDecoration: "underline wavy" },
];

const THEMES: Record<ThemeMode, { chrome: Extension; syntax: Extension }> = {
  dark: {
    chrome: EditorView.theme(CHROME, { dark: true }),
    syntax: syntaxHighlighting(HighlightStyle.define(SYNTAX, { themeType: "dark" })),
  },
  light: {
    chrome: EditorView.theme(CHROME, { dark: false }),
    syntax: syntaxHighlighting(HighlightStyle.define(SYNTAX, { themeType: "light" })),
  },
};

/** The preferences the editor itself reacts to. */
export type EditorPrefs = Pick<
  UserPreferences,
  "theme" | "fontSize" | "tabWidth" | "wordWrap" | "lineNumbers" | "autocompleteEnabled"
>;

const chromeSlot = new Compartment();
const syntaxSlot = new Compartment();
const fontSizeSlot = new Compartment();
const tabWidthSlot = new Compartment();
const wordWrapSlot = new Compartment();
const lineNumbersSlot = new Compartment();
const autocompleteSlot = new Compartment();

const fontSize = (px: number): Extension => EditorView.theme({ "&": { fontSize: `${px}px` } });
const tabWidth = (n: number): Extension => [EditorState.tabSize.of(n), indentUnit.of(" ".repeat(n))];
const wordWrap = (on: boolean): Extension => (on ? EditorView.lineWrapping : []);
// basicSetup always installs the gutter, so "off" hides it.
const lineNumbers = (on: boolean): Extension => (on ? [] : EditorView.theme({ ".cm-gutter.cm-lineNumbers": { display: "none !important" } }));
/** Off only stops suggestions while typing; Ctrl+Space still asks for them. */
const autocomplete = (on: boolean): Extension =>
  autocompletion({
    override: [createPythonCompletionSource()],
    activateOnTyping: on,
    activateOnTypingDelay: 120,
    maxRenderedOptions: 60,
    icons: true,
  });

export function applyEditorTheme(view: EditorView, theme: ThemeMode): void {
  view.dispatch({
    effects: [chromeSlot.reconfigure(THEMES[theme].chrome), syntaxSlot.reconfigure(THEMES[theme].syntax)],
  });
}

export function applyEditorPrefs(view: EditorView, prefs: Omit<EditorPrefs, "theme">): void {
  view.dispatch({
    effects: [
      fontSizeSlot.reconfigure(fontSize(prefs.fontSize)),
      tabWidthSlot.reconfigure(tabWidth(prefs.tabWidth)),
      wordWrapSlot.reconfigure(wordWrap(prefs.wordWrap)),
      lineNumbersSlot.reconfigure(lineNumbers(prefs.lineNumbers)),
      autocompleteSlot.reconfigure(autocomplete(prefs.autocompleteEnabled)),
    ],
  });
}

export interface EditorExtensionOptions {
  prefs: EditorPrefs;
  onRun: () => void;
  fimEnabled: () => boolean;
  /** The document changed through anything but loading a problem. */
  onEdit: () => void;
}

/** Marks a document change that is not the user's edit (e.g. restoring a draft). */
export const programmaticChange = Annotation.define<boolean>();

/**
 * Full Python editor stack. basicSetup supplies history, indentOnInput,
 * bracket matching, closeBrackets, line numbers, active line, fold gutter and
 * the search keymap; this layers the theme, jedi completion, FIM
 * ghost text, Tab indentation, the preference compartments and a top-precedence Ctrl/Cmd+Enter run binding.
 */
export function createEditorExtensions(opts: EditorExtensionOptions): Extension[] {
  const { prefs } = opts;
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
    tabWidthSlot.of(tabWidth(prefs.tabWidth)),
    autocompleteSlot.of(autocomplete(prefs.autocompleteEnabled)),
    fimExtension(opts.fimEnabled),
    keymap.of([indentWithTab]),
    chromeSlot.of(THEMES[prefs.theme].chrome),
    syntaxSlot.of(THEMES[prefs.theme].syntax),
    fontSizeSlot.of(fontSize(prefs.fontSize)),
    wordWrapSlot.of(wordWrap(prefs.wordWrap)),
    lineNumbersSlot.of(lineNumbers(prefs.lineNumbers)),
    EditorView.updateListener.of((u) => {
      if (u.docChanged && !u.transactions.some((tr) => tr.annotation(programmaticChange))) opts.onEdit();
    }),
    EditorView.contentAttributes.of({ "aria-label": "Python solution editor", spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
  ];
}
