import type { Completion, CompletionContext, CompletionResult, CompletionSource } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { CompletionItem } from "@elodev/contracts";
import { invoke } from "../../ipc";

const IDENT_BEFORE = /[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_FOR = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SKIP_NODES = new Set(["Comment", "String", "FormatString"]);

/** jedi completion kind → CodeMirror completion type (drives the option icon). */
const KIND_TO_TYPE: Record<string, string> = {
  function: "function",
  module: "namespace",
  class: "class",
  keyword: "keyword",
  statement: "variable",
  instance: "variable",
  param: "variable",
  path: "text",
  property: "property",
};

function insideSkippedNode(ctx: CompletionContext): boolean {
  let node = syntaxTree(ctx.state).resolveInner(ctx.pos, -1);
  for (let depth = 0; depth < 4 && node; depth++) {
    if (SKIP_NODES.has(node.name)) return true;
    if (!node.parent) break;
    node = node.parent;
  }
  return false;
}

function toCompletion(item: CompletionItem, index: number): Completion {
  const dunder = item.label.startsWith("__");
  const priv = !dunder && item.label.startsWith("_");
  return {
    label: item.label,
    type: KIND_TO_TYPE[item.kind] ?? "variable",
    detail: item.detail ?? undefined,
    // Preserve jedi's relevance order while pushing private names down.
    boost: Math.max(-99, (dunder ? -40 : priv ? -20 : 0) - Math.min(index, 50) / 5),
  };
}

/**
 * Jedi-backed completion via the Rust sidecar. Activates on identifier
 * characters and right after ".", drops responses superseded by newer
 * requests, and stays silent on any IPC failure. Each editor needs its own source,
 * so one editor's typing never cancels another's suggestions.
 */
export function createPythonCompletionSource(): CompletionSource {
  let latestRequest = 0;
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const word = ctx.matchBefore(IDENT_BEFORE);
    const from = word ? word.from : ctx.pos;
    const afterDot = from > 0 && ctx.state.sliceDoc(from - 1, from) === ".";
    if (!ctx.explicit && !word && !afterDot) return null;
    if (insideSkippedNode(ctx)) return null;

    const requestId = ++latestRequest;
    const line = ctx.state.doc.lineAt(ctx.pos);
    let items: CompletionItem[];
    try {
      items = await invoke("cmd_autocomplete_python", {
        code: ctx.state.doc.toString(),
        line: line.number,
        column: ctx.pos - line.from,
      });
    } catch {
      return null;
    }
    if (requestId !== latestRequest || ctx.aborted) return null;
    if (!Array.isArray(items) || items.length === 0) return null;

    const seen = new Set<string>();
    const options: Completion[] = [];
    for (const item of items) {
      if (!item || typeof item.label !== "string" || seen.has(item.label)) continue;
      seen.add(item.label);
      options.push(toCompletion(item, options.length));
    }
    if (options.length === 0) return null;

    return { from, options, validFor: VALID_FOR };
  };
}
