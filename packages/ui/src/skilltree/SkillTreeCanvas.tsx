import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Node,
  type NodeTypes,
} from "@xyflow/react";
import type { SkillLaunchAction, SkillNodeData, ThemeMode } from "@elodev/contracts";
import SkillNode, { SkillTreeInteractionContext, type SkillTreeInteraction } from "./SkillNode";
import { SKILL_NODE_HEIGHT, SKILL_NODE_WIDTH, layoutSkillTree, type SkillFlowData } from "./treeLayout";
import "./skilltree.css";

export interface SkillTreeCanvasProps {
  nodes: SkillNodeData[];
  readOnly: boolean;
  onSelectSkill?: (skillId: string, action: SkillLaunchAction) => void;
  height?: number | string;
  className?: string;
  /** Matches the page's data-theme; defaults to dark. */
  themeMode?: ThemeMode;
}

const NODE_TYPES: NodeTypes = { skill: SkillNode };
// React Flow 13 padding is absolute px (or a "px"/"%" string), not a viewport fraction.
// Leave a little extra room at the top for the legend so the framed tree never hides behind it.
const FIT_VIEW_OPTIONS = {
  padding: { top: 48, right: 24, bottom: 24, left: 24 },
  maxZoom: 1.1,
};
/** The widest row is ~4k px wide; keep minZoom low enough that fitView is never clamped. */
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 1.75;
// React Flow is MIT-licensed and does not require a visible attribution.
const PRO_OPTIONS = { hideAttribution: true };
/** How far past the outermost skills the canvas can be panned. */
const PAN_MARGIN = { x: 480, y: 280 } as const;

const LEGEND: ReadonlyArray<{ label: string; dot: CSSProperties }> = [
  { label: "Locked", dot: { border: "1px dashed var(--text-dim)" } },
  { label: "Unlocked", dot: { background: "color-mix(in srgb, var(--cobalt) 45%, var(--card))" } },
  { label: "Practiced", dot: { background: "var(--violet)" } },
  { label: "Mastered", dot: { background: "var(--cobalt)" } },
];

function SkillTreeInner({ nodes, readOnly, onSelectSkill, height, className, themeMode = "dark" }: SkillTreeCanvasProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { fitView } = useReactFlow();
  // fitView is a no-op until React Flow has attached its pan/zoom handler and measured the nodes.
  const [ready, setReady] = useState(false);
  const layout = useMemo(() => layoutSkillTree(nodes), [nodes]);
  const count = layout.nodes.length;

  const [openId, setOpenId] = useState<string | null>(null);
  const [openedByKeyboard, setOpenedByKeyboard] = useState(false);
  const onSelectRef = useRef(onSelectSkill);
  onSelectRef.current = onSelectSkill;

  const translateExtent = useMemo<[[number, number], [number, number]] | undefined>(() => {
    if (layout.nodes.length === 0) return undefined;
    const xs = layout.nodes.map((n) => n.position.x);
    const ys = layout.nodes.map((n) => n.position.y);
    return [
      [Math.min(...xs) - PAN_MARGIN.x, Math.min(...ys) - PAN_MARGIN.y],
      [Math.max(...xs) + SKILL_NODE_WIDTH + PAN_MARGIN.x, Math.max(...ys) + SKILL_NODE_HEIGHT + PAN_MARGIN.y],
    ];
  }, [layout]);

  // Frame the tree once, after React Flow has mounted its pan/zoom handler and painted a
  // couple of frames so the nodes have been measured. fitView itself queues until the
  // nodes are ready. A pack update that adds skills later must not throw away where the
  // user has panned to.
  const framedRef = useRef(false);
  useEffect(() => {
    if (!ready || count === 0 || framedRef.current) return;
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        if (framedRef.current) return;
        framedRef.current = true;
        void fitView(FIT_VIEW_OPTIONS);
      });
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(secondFrame);
    };
  }, [ready, count, fitView]);

  // Drop a stale open strip if its node disappeared or the canvas became read-only.
  useEffect(() => {
    if (openId === null) return;
    if (readOnly || !layout.nodes.some((n) => n.id === openId)) setOpenId(null);
  }, [layout, openId, readOnly]);

  const openIdRef = useRef<string | null>(null);
  openIdRef.current = openId;

  const close = useCallback((restoreFocus: boolean) => {
    const prev = openIdRef.current;
    if (prev === null) return;
    setOpenId(null);
    if (restoreFocus) {
      requestAnimationFrame(() => {
        rootRef.current?.querySelector<HTMLElement>(`[data-skill-id="${cssEscape(prev)}"]`)?.focus({ preventScroll: true });
      });
    }
  }, []);

  const toggle = useCallback((skillId: string, viaKeyboard: boolean) => {
    setOpenedByKeyboard(viaKeyboard);
    setOpenId((prev) => (prev === skillId ? null : skillId));
  }, []);

  const launch = useCallback((skillId: string, action: SkillLaunchAction) => {
    setOpenId(null);
    onSelectRef.current?.(skillId, action);
  }, []);

  // Esc anywhere and click-away outside the canvas close the strip.
  useEffect(() => {
    if (openId === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) close(rootRef.current?.contains(document.activeElement) ?? false);
    };
    const onPointer = (e: PointerEvent) => {
      const root = rootRef.current;
      if (root && e.target instanceof globalThis.Node && !root.contains(e.target)) close(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, [openId, close]);

  const interaction = useMemo<SkillTreeInteraction>(
    () => ({ readOnly, openId, openedByKeyboard, toggle, close, launch }),
    [readOnly, openId, openedByKeyboard, toggle, close, launch],
  );

  const onPaneClick = useCallback(() => close(false), [close]);
  const mastered = useMemo(() => nodes.filter((n) => n.state === "mastered").length, [nodes]);

  return (
    <div
      ref={rootRef}
      className={["sk-canvas", className].filter(Boolean).join(" ")}
      style={{ height: height ?? 560 }}
      role="region"
      aria-label={`Skill tree: ${mastered} of ${count} skills mastered${readOnly ? "" : ". Select an unlocked skill to grind it, or select any skill to attempt a skill-skip."}`}
    >
      <SkillTreeInteractionContext.Provider value={interaction}>
        <ReactFlow
          nodes={layout.nodes}
          edges={layout.edges}
          nodeTypes={NODE_TYPES}
          forceColorMode={themeMode}
          translateExtent={translateExtent}
          fitViewOptions={FIT_VIEW_OPTIONS}
          proOptions={PRO_OPTIONS}
          minZoom={MIN_ZOOM}
          maxZoom={MAX_ZOOM}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          edgesReconnectable={false}
          elementsSelectable={false}
          connectOnClick={false}
          deleteKeyCode={null}
          selectionKeyCode={null}
          multiSelectionKeyCode={null}
          zoomOnDoubleClick={false}
          zoomOnScroll={!readOnly}
          preventScrolling={!readOnly}
          onInit={() => setReady(true)}
          onPaneClick={onPaneClick}
        />
      </SkillTreeInteractionContext.Provider>
      <div className="sk-canvas__legend" aria-hidden="true">
        {LEGEND.map((l) => (
          <span key={l.label}>
            <span className="sk-canvas__dot" style={l.dot} />
            {l.label}
          </span>
        ))}
      </div>
      {count === 0 && <div className="sk-canvas__empty">No skills to display yet.</div>}
    </div>
  );
}

function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

export default function SkillTreeCanvas(props: SkillTreeCanvasProps) {
  return (
    <ReactFlowProvider>
      <SkillTreeInner {...props} />
    </ReactFlowProvider>
  );
}
