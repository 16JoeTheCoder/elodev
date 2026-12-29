import { completionStatus } from "@codemirror/autocomplete";
import { Prec, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";

const OLLAMA_URL = "http://127.0.0.1:11434/api/generate";
const MODEL = "qwen2.5-coder:0.5b-base";
const DEBOUNCE_MS = 150;
const OFFLINE_BACKOFF_MS = 30_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_PREFIX = 6_000;
const MAX_SUFFIX = 2_000;
const MAX_GHOST_LINES = 8;
/** Control tokens of the model: generation ends at any of them, and none may reach the editor. */
const CONTROL_TOKENS = [
  "<|endoftext|>",
  "<|fim_prefix|>",
  "<|fim_middle|>",
  "<|fim_suffix|>",
  "<|fim_pad|>",
  "<|repo_name|>",
  "<|file_sep|>",
  "<|im_start|>",
  "<|im_end|>",
];

interface Ghost {
  pos: number;
  text: string;
}

const setGhost = StateEffect.define<Ghost | null>();

class InlineGhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  override eq(other: InlineGhostWidget): boolean {
    return other.text === this.text;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-fim-ghost";
    span.setAttribute("aria-hidden", "true");
    span.textContent = this.text;
    return span;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

class BlockGhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  override eq(other: BlockGhostWidget): boolean {
    return other.text === this.text;
  }
  toDOM(): HTMLElement {
    const div = document.createElement("div");
    div.className = "cm-fim-ghost-block";
    div.setAttribute("aria-hidden", "true");
    div.textContent = this.text;
    return div;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorations(ghost: Ghost | null, doc: Text): DecorationSet {
  if (!ghost || ghost.pos > doc.length) return Decoration.none;
  const [first, ...rest] = ghost.text.split("\n");
  const ranges = [];
  if (first) ranges.push(Decoration.widget({ widget: new InlineGhostWidget(first), side: 1 }).range(ghost.pos));
  if (rest.length > 0) {
    const lineEnd = doc.lineAt(ghost.pos).to;
    ranges.push(Decoration.widget({ widget: new BlockGhostWidget(rest.join("\n")), side: 2, block: true }).range(lineEnd));
  }
  return ranges.length ? Decoration.set(ranges, true) : Decoration.none;
}

const ghostField = StateField.define<Ghost | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setGhost)) return e.value;
    if (value && (tr.docChanged || tr.selection)) return null;
    return value;
  },
  provide: (f) => EditorView.decorations.compute([f], (state) => buildDecorations(state.field(f), state.doc)),
});

/** Module-wide offline backoff shared by every editor instance. */
let offlineUntil = 0;

function cursorEligible(state: EditorState): number | null {
  const sel = state.selection.main;
  if (!sel.empty || state.selection.ranges.length > 1) return null;
  const line = state.doc.lineAt(sel.head);
  const after = state.sliceDoc(sel.head, line.to);
  // Only suggest at end of line or before trailing closers, where ghost text reads naturally.
  if (!/^[\s)\]}'":,]*$/.test(after)) return null;
  const before = state.sliceDoc(line.from, sel.head);
  if (before.trim().length === 0 && line.number > 1 && state.doc.line(line.number - 1).text.trim().length === 0) return null;
  return sel.head;
}

function cleanCompletion(raw: string, after: string): string {
  let text = raw.replace(/\r\n/g, "\n");
  for (const token of CONTROL_TOKENS) {
    const at = text.indexOf(token);
    if (at >= 0) text = text.slice(0, at);
  }
  const lines = text.split("\n").slice(0, MAX_GHOST_LINES);
  text = lines.join("\n").replace(/\s+$/, "");
  // Drop a suffix echo (model repeating the closers already after the cursor).
  const closers = after.trim();
  if (closers && text.endsWith(closers)) text = text.slice(0, text.length - closers.length).replace(/\s+$/, "");
  return text;
}

/** Text around the cursor. Long documents are cut at line breaks, never in the middle of a line. */
function contextAround(state: EditorState, pos: number): { prefix: string; suffix: string } {
  const { doc } = state;
  let from = Math.max(0, pos - MAX_PREFIX);
  if (from > 0) {
    const line = doc.lineAt(from);
    if (line.from !== from && line.to < pos) from = line.to + 1;
  }
  let to = Math.min(doc.length, pos + MAX_SUFFIX);
  if (to < doc.length) {
    const line = doc.lineAt(to);
    if (line.to !== to && line.from > pos) to = line.from;
  }
  return { prefix: doc.sliceString(from, pos), suffix: doc.sliceString(pos, to) };
}

function fimPlugin(enabled: () => boolean) {
  return ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | null = null;
      controller: AbortController | null = null;

      constructor(readonly view: EditorView) {}

      update(update: ViewUpdate) {
        if (!update.docChanged && !update.selectionSet) return;
        this.cancel();
        if (!enabled()) return;
        const typed = update.transactions.some(
          (tr) => tr.isUserEvent("input") && !tr.isUserEvent("input.complete") && !tr.isUserEvent("input.paste"),
        );
        if (!typed || Date.now() < offlineUntil) return;
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.request();
        }, DEBOUNCE_MS);
      }

      cancel() {
        if (this.timer !== null) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        if (this.controller) {
          this.controller.abort();
          this.controller = null;
        }
      }

      async request() {
        const view = this.view;
        const state = view.state;
        if (!enabled() || Date.now() < offlineUntil) return;
        if (completionStatus(state) !== null) return;
        const pos = cursorEligible(state);
        if (pos === null) return;

        const { prefix, suffix } = contextAround(state, pos);
        const controller = new AbortController();
        this.controller = controller;
        // A slow (cold-loading) model is not "offline": time out quietly without backoff.
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

        try {
          const res = await fetch(OLLAMA_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              model: MODEL,
              prompt: `<|fim_prefix|>${prefix}<|fim_suffix|>${suffix}<|fim_middle|>`,
              raw: true,
              stream: false,
              options: { num_predict: 64, temperature: 0.1, stop: [...CONTROL_TOKENS, "\n\n\n"] },
            }),
          });
          if (!res.ok) {
            offlineUntil = Date.now() + OFFLINE_BACKOFF_MS;
            return;
          }
          const body: unknown = await res.json();
          if (this.controller !== controller) return;
          const response =
            body && typeof body === "object" && typeof (body as { response?: unknown }).response === "string"
              ? (body as { response: string }).response
              : "";
          const current = view.state;
          if (current.doc !== state.doc || current.selection.main.head !== pos || !enabled()) return;
          if (completionStatus(current) !== null) return;
          const line = current.doc.lineAt(pos);
          const text = cleanCompletion(response, current.sliceDoc(pos, line.to));
          if (!text) return;
          view.dispatch({ effects: setGhost.of({ pos, text }) });
        } catch (err) {
          const aborted = err instanceof DOMException && err.name === "AbortError";
          // Unreachable / refused / malformed: stay quiet and back off.
          if (!aborted) offlineUntil = Date.now() + OFFLINE_BACKOFF_MS;
        } finally {
          clearTimeout(timeout);
          if (this.controller === controller) this.controller = null;
        }
      }

      destroy() {
        this.cancel();
      }
    },
  );
}

function acceptGhost(view: EditorView): boolean {
  const ghost = view.state.field(ghostField, false);
  if (!ghost) return false;
  view.dispatch({
    changes: { from: ghost.pos, insert: ghost.text },
    selection: { anchor: ghost.pos + ghost.text.length },
    effects: setGhost.of(null),
    userEvent: "input.complete",
    scrollIntoView: true,
  });
  return true;
}

/** Clears any visible ghost suggestion (e.g. when the toggle is switched off). */
export function dismissFimGhost(view: EditorView): boolean {
  if (!view.state.field(ghostField, false)) return false;
  view.dispatch({ effects: setGhost.of(null) });
  return true;
}

/**
 * Optional Ollama fill-in-the-middle ghost text. 150ms debounce, in-flight
 * requests aborted on every keystroke, Tab accepts, Esc or any edit dismisses,
 * silent 30s backoff when Ollama is unreachable.
 */
export function fimExtension(enabled: () => boolean): Extension {
  return [
    ghostField,
    fimPlugin(enabled),
    Prec.highest(
      keymap.of([
        { key: "Tab", run: acceptGhost },
        { key: "Escape", run: dismissFimGhost },
      ]),
    ),
  ];
}
