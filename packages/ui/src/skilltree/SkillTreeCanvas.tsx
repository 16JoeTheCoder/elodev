import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Node,
  type NodeTypes,
} from "@xyflow/react";
import type { SkillLaunchAction, SkillNodeData } from "@elodev/contracts";
import SkillNode, { SkillTreeInteractionContext, type SkillTreeInteraction } from "./SkillNode";
import { SKILL_NODE_HEIGHT, SKILL_NODE_WIDTH, layoutSkillTree, type SkillFlowData } from "./treeLayout";

export interface SkillTreeCanvasProps {
  nodes: SkillNodeData[];
  readOnly: boolean;
  onSelectSkill?: (skillId: string, action: SkillLaunchAction) => void;
  height?: number | string;
  className?: string;
}

const NODE_TYPES: NodeTypes = { skill: SkillNode };
const FIT_VIEW_OPTIONS = { padding: 0.12, maxZoom: 1.1 } as const;
/** Below this zoom node labels are unreadable, so open at the top of the tree instead of fitting all of it. */
const READABLE_ZOOM = 0.72;
const TOP_INSET = 72;

const STYLE_ID = "elodev-skill-tree-canvas-styles";
const STYLES = `
.sk-canvas {
  position: relative;
  width: 100%;
  min-height: 240px;
  border-radius: var(--radius-card);
  border: 1px solid var(--hairline);
  background:
    radial-gradient(60% 40% at 50% 0%, var(--cobalt-glow) 0%, transparent 70%),
    radial-gradient(50% 50% at 100% 100%, var(--violet-glow) 0%, transparent 70%),
    var(--void);
  overflow: hidden;
  isolation: isolate;
}
.sk-canvas .react-flow {
  --xy-background-color: transparent;
  --xy-background-pattern-color: var(--hairline);
  --xy-edge-stroke: var(--hairline-strong);
  --xy-controls-button-background-color: var(--elevated);
  --xy-controls-button-background-color-hover: var(--card);
  --xy-controls-button-color: var(--text-muted);
  --xy-controls-button-color-hover: var(--text);
  --xy-controls-button-border-color: var(--hairline);
  --xy-controls-box-shadow: 0 8px 24px -8px rgba(0, 0, 0, 0.7);
  --xy-minimap-background-color: var(--card);
  --xy-minimap-mask-background-color: color-mix(in srgb, var(--void) 70%, transparent);
  --xy-minimap-mask-stroke-color: var(--hairline-strong);
  --xy-minimap-mask-stroke-width: 1;
  --xy-minimap-node-background-color: var(--hairline-strong);
  background: transparent;
  font-family: var(--font-sans);
}
.sk-canvas .react-flow__controls {
  border: 1px solid var(--hairline);
  border-radius: var(--radius-control);
  overflow: hidden;
}
.sk-canvas .react-flow__controls-button svg { fill: currentColor; }
.sk-canvas .react-flow__minimap {
  border: 1px solid var(--hairline);
  border-radius: var(--radius-control);
  overflow: hidden;
}
.sk-canvas .react-flow__minimap-node { fill: var(--hairline-strong); stroke: none; }
.sk-canvas .react-flow__minimap-node.sk-mm--unlocked { fill: color-mix(in srgb, var(--cobalt) 45%, var(--card)); }
.sk-canvas .react-flow__minimap-node.sk-mm--practiced { fill: var(--violet); }
.sk-canvas .react-flow__minimap-node.sk-mm--mastered { fill: var(--cobalt); }
.sk-canvas .react-flow__node-skill { background: transparent; border: none; padding: 0; }
.sk-canvas .react-flow__edge-path { transition: stroke var(--dur-med) var(--ease-out); }
.sk-canvas .react-flow__node-toolbar { z-index: 10; }
.sk-canvas .react-flow__attribution { background: transparent; opacity: 0.5; }
.sk-canvas .react-flow__attribution a { color: var(--text-dim); }
.sk-canvas__empty {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--text-dim);
  font-size: 13px;
  pointer-events: none;
}
.sk-canvas__legend {
  position: absolute;
  left: var(--space-3);
  top: var(--space-3);
  z-index: 5;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  pointer-events: none;
}
.sk-canvas__legend .pill { background: color-mix(in srgb, var(--elevated) 85%, transparent); backdrop-filter: blur(6px); }
.sk-canvas__dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
`;

function ensureStyles(): void {
  if (typeof document === "undefined") return;
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ID;
    document.head.appendChild(el);
  }
  if (el.textContent !== STYLES) el.textContent = STYLES;
}
ensureStyles();

const LEGEND: ReadonlyArray<{ label: string; dot: CSSProperties }> = [
  { label: "Locked", dot: { border: "1px dashed var(--text-dim)" } },
  { label: "Unlocked", dot: { background: "color-mix(in srgb, var(--cobalt) 45%, var(--card))" } },
  { label: "Practiced", dot: { background: "var(--violet)" } },
  { label: "Mastered", dot: { background: "var(--cobalt)", boxShadow: "0 0 8px var(--cobalt)" } },
];

function minimapClass(node: Node): string {
  const data = node.data as Partial<SkillFlowData> | undefined;
  return data?.skill ? `sk-mm--${data.skill.state}` : "";
}

function SkillTreeInner({ nodes, readOnly, onSelectSkill, height, className }: SkillTreeCanvasProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { fitView, setViewport } = useReactFlow();
  // setViewport is a no-op until React Flow has attached its pan/zoom handler.
  const [ready, setReady] = useState(false);
  const layout = useMemo(() => layoutSkillTree(nodes), [nodes]);
  const count = layout.nodes.length;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const [openId, setOpenId] = useState<string | null>(null);
  const [openedByKeyboard, setOpenedByKeyboard] = useState(false);
  const onSelectRef = useRef(onSelectSkill);
  onSelectRef.current = onSelectSkill;

  // Frame the tree on mount (once pan/zoom is ready) and whenever the number of skills changes.
  useEffect(() => {
    if (!ready || count === 0) return;
    const el = rootRef.current;
    const placed = layoutRef.current.nodes;
    const minX = Math.min(...placed.map((n) => n.position.x));
    const maxX = Math.max(...placed.map((n) => n.position.x)) + SKILL_NODE_WIDTH;
    const minY = Math.min(...placed.map((n) => n.position.y));
    const maxY = Math.max(...placed.map((n) => n.position.y)) + SKILL_NODE_HEIGHT;
    const fits = el ? Math.min(el.clientWidth / (maxX - minX), el.clientHeight / (maxY - minY)) >= READABLE_ZOOM : true;
    if (fits || !el) {
      void fitView(FIT_VIEW_OPTIONS);
      return;
    }
    const top = placed.filter((n) => n.position.y === minY);
    const topCenter = top.reduce((sum, n) => sum + n.position.x + SKILL_NODE_WIDTH / 2, 0) / top.length;
    void setViewport({ x: el.clientWidth / 2 - topCenter * READABLE_ZOOM, y: TOP_INSET - minY * READABLE_ZOOM, zoom: READABLE_ZOOM });
  }, [ready, count, fitView, setViewport]);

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
      aria-label={`Skill tree: ${mastered} of ${count} skills mastered${readOnly ? "" : ". Select a skill to grind it or attempt a skill-skip."}`}
    >
      <SkillTreeInteractionContext.Provider value={interaction}>
        <ReactFlow
          nodes={layout.nodes}
          edges={layout.edges}
          nodeTypes={NODE_TYPES}
          forceColorMode="dark"
          fitViewOptions={FIT_VIEW_OPTIONS}
          minZoom={0.2}
          maxZoom={1.75}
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
          attributionPosition="top-right"
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1} />
          <Controls showInteractive={false} position="bottom-left" aria-label="Skill tree zoom controls" />
          {count > 12 && (
            <MiniMap
              position="bottom-right"
              pannable
              zoomable={!readOnly}
              nodeClassName={minimapClass}
              nodeBorderRadius={6}
              ariaLabel="Skill tree overview"
            />
          )}
        </ReactFlow>
      </SkillTreeInteractionContext.Provider>
      <div className="sk-canvas__legend" aria-hidden="true">
        {LEGEND.map((l) => (
          <span key={l.label} className="pill">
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
