import type { Edge, Node } from "@xyflow/react";
import { Position } from "@xyflow/react";
import type { SkillNodeData, SkillState } from "@elodev/contracts";

/** Data carried by every skill node rendered on the canvas. */
export type SkillFlowData = { skill: SkillNodeData };
export type SkillFlowNode = Node<SkillFlowData, "skill">;
export type SkillFlowEdge = Edge<{ sourceState: SkillState }>;

export const SKILL_NODE_WIDTH = 240;
export const SKILL_NODE_HEIGHT = 64;
const COLUMN_GAP = 32;
const ROW_GAP = 104;
const SWEEPS = 6;

const PITCH_X = SKILL_NODE_WIDTH + COLUMN_GAP;
const PITCH_Y = SKILL_NODE_HEIGHT + ROW_GAP;

function clampTier(tier: number): number {
  if (!Number.isFinite(tier)) return 0;
  return Math.max(0, Math.round(tier));
}

function compareSeed(a: SkillNodeData, b: SkillNodeData): number {
  if (a.minElo !== b.minElo) return a.minElo - b.minElo;
  const byLabel = a.label.localeCompare(b.label);
  if (byLabel !== 0) return byLabel;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function edgeStyle(state: SkillState): Edge["style"] {
  switch (state) {
    case "mastered":
      return {
        stroke: "var(--cobalt)",
        strokeWidth: 2,
      };
    case "practiced":
      return {
        stroke: "color-mix(in srgb, var(--violet) 80%, var(--text))",
        strokeWidth: 1.5,
      };
    default:
      return { stroke: "var(--hairline-strong)", strokeWidth: 1 };
  }
}

/**
 * Deterministic layered DAG layout: one row per `tier` (top → bottom), nodes
 * ordered inside each row by iterated barycenter sweeps (down via prereqs, up
 * via dependants) to minimise edge crossings, then centred on x = 0.
 */
export function layoutSkillTree(nodes: SkillNodeData[]): { nodes: Node[]; edges: Edge[] } {
  const byId = new Map<string, SkillNodeData>();
  for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const unique = [...byId.values()];

  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const n of unique) {
    parents.set(n.id, []);
    children.set(n.id, []);
  }
  for (const n of unique) {
    for (const p of n.prereqs) {
      if (!byId.has(p) || p === n.id) continue;
      parents.get(n.id)!.push(p);
      children.get(p)!.push(n.id);
    }
  }

  const tiers = new Map<number, SkillNodeData[]>();
  for (const n of unique) {
    const t = clampTier(n.tier);
    const row = tiers.get(t);
    if (row) row.push(n);
    else tiers.set(t, [n]);
  }
  const tierKeys = [...tiers.keys()].sort((a, b) => a - b);
  const rows: string[][] = tierKeys.map((t) => tiers.get(t)!.sort(compareSeed).map((n) => n.id));

  const x = new Map<string, number>();
  const place = (row: string[]): void => {
    const offset = (row.length - 1) / 2;
    row.forEach((id, i) => x.set(id, (i - offset) * PITCH_X));
  };
  rows.forEach(place);

  const reorder = (row: string[], neighbours: Map<string, string[]>): void => {
    const keyed = row.map((id, index) => {
      const linked = neighbours.get(id)!;
      const own = x.get(id)!;
      const bary = linked.length === 0 ? own : linked.reduce((sum, other) => sum + x.get(other)!, 0) / linked.length;
      return { id, index, bary };
    });
    keyed.sort((a, b) => a.bary - b.bary || a.index - b.index || (a.id < b.id ? -1 : 1));
    keyed.forEach((k, i) => {
      row[i] = k.id;
    });
    place(row);
  };

  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    for (let r = 1; r < rows.length; r++) reorder(rows[r]!, parents);
    for (let r = rows.length - 2; r >= 0; r--) reorder(rows[r]!, children);
  }

  const flowNodes: SkillFlowNode[] = [];
  rows.forEach((row, r) => {
    for (const id of row) {
      const skill = byId.get(id)!;
      flowNodes.push({
        id,
        type: "skill",
        position: { x: x.get(id)! - SKILL_NODE_WIDTH / 2, y: r * PITCH_Y },
        data: { skill },
        width: SKILL_NODE_WIDTH,
        height: SKILL_NODE_HEIGHT,
        sourcePosition: Position.Bottom,
        targetPosition: Position.Top,
        draggable: false,
        connectable: false,
        deletable: false,
        selectable: false,
        ariaLabel: `${skill.label}: ${skill.state}, ${skill.solvedCount} of ${skill.problemCount} solved`,
      });
    }
  });

  const flowEdges: SkillFlowEdge[] = [];
  for (const n of unique) {
    for (const p of parents.get(n.id)!) {
      const source = byId.get(p)!;
      const lit = source.state === "mastered";
      // An edge that jumps a row would cut through the nodes in between: step it around, behind them.
      const skips = clampTier(n.tier) - clampTier(source.tier) >= 2;
      flowEdges.push({
        id: `${p}->${n.id}`,
        source: p,
        target: n.id,
        type: skips ? "smoothstep" : "default",
        data: { sourceState: source.state },
        className: `sk-edge sk-edge--${source.state}`,
        style: skips ? { ...edgeStyle(source.state), opacity: 0.72 } : edgeStyle(source.state),
        selectable: false,
        focusable: false,
        deletable: false,
        reconnectable: false,
        zIndex: skips ? -1 : lit ? 2 : source.state === "practiced" ? 1 : 0,
      });
    }
  }

  return { nodes: flowNodes, edges: flowEdges };
}
