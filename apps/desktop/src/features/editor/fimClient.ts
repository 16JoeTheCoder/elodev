import { completionStatus } from "@codemirror/autocomplete";
import { Prec, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";

export interface FimConfig {
  /** Ollama base URL, without a trailing slash. Automatic probes are loopback only. */
  baseUrl: string;
  /** FIM model for inline ghost text. Kept separate from the agent chat model (P2-1). */
  model: string;
}

/** Defaults for inline fill-in-the-middle ghost text. */
export const DEFAULT_FIM_CONFIG: FimConfig = {
  baseUrl: "http://127.0.0.1:11434",
  model: "qwen2.5-coder:0.5b-base",
};
export const OLLAMA_BASE_URL = DEFAULT_FIM_CONFIG.baseUrl;
export const FIM_MODEL = DEFAULT_FIM_CONFIG.model;
const OLLAMA_URL = `${OLLAMA_BASE_URL}/api/generate`;
const MODEL = FIM_MODEL;
const DEBOUNCE_MS = 150;
const OFFLINE_BACKOFF_MS = 30_000;
const STATUS_FETCH_TIMEOUT_MS = 2_000;
const STATUS_CACHE_MS = 10_000;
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

export type FimStatus =
  | { state: "ready"; baseUrl: string; model: string }
  | { state: "model-missing"; baseUrl: string; model: string }
  | { state: "unreachable"; baseUrl: string; model: string; nonLoopback?: boolean };

let fimStatusCache: { key: string; at: number; status: FimStatus } | null = null;
let fimStatusBackoffUntil = 0;
let fimStatusInFlight: { key: string; promise: Promise<FimStatus> } | null = null;

/** Automatic probes never leave the machine. */
export function isLoopbackOllamaUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function hasFimModel(names: string[], model: string): boolean {
  return names.some(
    (name) => name === model || (!model.includes(":") && (name === `${model}:latest` || name.startsWith(`${model}:`))),
  );
}

function markFimUnreachable(baseUrl: string, model: string, key: string): FimStatus {
  const status: FimStatus = { state: "unreachable", baseUrl, model };
  const at = Date.now();
  fimStatusCache = { key, at, status };
  fimStatusBackoffUntil = at + OFFLINE_BACKOFF_MS;
  offlineUntil = Math.max(offlineUntil, fimStatusBackoffUntil);
  return status;
}

async function probeFimStatus(baseUrl: string, model: string, key: string): Promise<FimStatus> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STATUS_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { method: "GET", signal: controller.signal });
    if (!res.ok) return markFimUnreachable(baseUrl, model, key);
    const body: unknown = await res.json();
    const models =
      body && typeof body === "object" && Array.isArray((body as { models?: unknown }).models)
        ? (body as { models: unknown[] }).models
        : [];
    const names: string[] = [];
    for (const entry of models) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { name?: unknown; model?: unknown };
      if (typeof record.name === "string") names.push(record.name);
      if (typeof record.model === "string") names.push(record.model);
    }
    const ready = hasFimModel(names, model);
    fimStatusBackoffUntil = 0;
    if (ready) offlineUntil = 0;
    const status: FimStatus = ready
      ? { state: "ready", baseUrl, model }
      : { state: "model-missing", baseUrl, model };
    fimStatusCache = { key, at: Date.now(), status };
    return status;
  } catch {
    return markFimUnreachable(baseUrl, model, key);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Lazy, non-blocking Ollama status check for ghost text: asks `/api/tags` whether
 * the FIM model is installed. Never called on startup; results are cached briefly,
 * an unreachable endpoint keeps the silent 30s backoff, and non-loopback URLs are
 * never probed automatically.
 */
export function checkFimStatus(
  config: FimConfig = DEFAULT_FIM_CONFIG,
  options: { force?: boolean } = {},
): Promise<FimStatus> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const model = config.model;
  if (!isLoopbackOllamaUrl(baseUrl)) {
    return Promise.resolve({ state: "unreachable", baseUrl, model, nonLoopback: true });
  }
  const key = `${baseUrl}\n${model}`;
  const now = Date.now();
  if (!options.force && fimStatusCache && fimStatusCache.key === key) {
    const fresh = now - fimStatusCache.at < STATUS_CACHE_MS;
    const backingOff = fimStatusCache.status.state === "unreachable" && now < fimStatusBackoffUntil;
    if (fresh || backingOff) return Promise.resolve(fimStatusCache.status);
  }
  if (fimStatusInFlight && fimStatusInFlight.key === key) return fimStatusInFlight.promise;
  const promise = probeFimStatus(baseUrl, model, key);
  fimStatusInFlight = { key, promise };
  promise.then(
    () => {
      if (fimStatusInFlight?.promise === promise) fimStatusInFlight = null;
    },
    () => {
      if (fimStatusInFlight?.promise === promise) fimStatusInFlight = null;
    },
  );
  return promise;
}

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
