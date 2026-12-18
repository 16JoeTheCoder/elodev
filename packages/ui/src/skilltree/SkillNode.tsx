import { createContext, memo, useContext, useEffect, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { Handle, NodeToolbar, Position, type NodeProps } from "@xyflow/react";
import type { SkillLaunchAction, SkillState } from "@elodev/contracts";
import type { SkillFlowNode } from "./treeLayout";

export interface SkillTreeInteraction {
  readOnly: boolean;
  /** Node whose launch strip is open, or null. */
  openId: string | null;
  /** True when the strip was opened from the keyboard (focus moves into it). */
  openedByKeyboard: boolean;
  toggle: (skillId: string, viaKeyboard: boolean) => void;
  close: (restoreFocus: boolean) => void;
  launch: (skillId: string, action: SkillLaunchAction) => void;
}

export const SkillTreeInteractionContext = createContext<SkillTreeInteraction>({
  readOnly: true,
  openId: null,
  openedByKeyboard: false,
  toggle: () => undefined,
  close: () => undefined,
  launch: () => undefined,
});

const STYLE_ID = "elodev-skill-node-styles";
const STYLES = `
.sk-node {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 0 var(--space-3) 0 var(--space-2);
  border-radius: var(--radius-control);
  background:
    radial-gradient(120% 90% at 50% 0%, rgba(255, 255, 255, 0.05) 0%, transparent 60%),
    var(--card);
  border: 1px solid var(--hairline-strong);
  color: var(--text);
  font-family: var(--font-sans);
  text-align: left;
  cursor: default;
  outline: none;
  transition: box-shadow var(--dur-med) var(--ease-out), border-color var(--dur-med) var(--ease-out), transform var(--dur-fast) var(--ease-out);
}
.sk-node--interactive { cursor: pointer; }
.sk-node--interactive:hover { transform: translateY(-1px); border-color: color-mix(in srgb, var(--cobalt) 45%, var(--hairline-strong)); }
.sk-node:focus-visible { box-shadow: 0 0 0 2px var(--void), 0 0 0 4px var(--cobalt); }
.sk-node--open { border-color: var(--cobalt); box-shadow: 0 0 0 1px var(--cobalt), 0 0 24px var(--cobalt-glow); }

.sk-node--locked {
  border-style: dashed;
  border-color: var(--hairline-strong);
  background: var(--void);
  color: var(--text-dim);
}
.sk-node--locked .sk-node__label { color: var(--text-dim); }
.sk-node--locked .sk-node__meta { color: var(--text-dim); opacity: 0.8; }

.sk-node--unlocked {
  border-color: color-mix(in srgb, var(--cobalt) 40%, var(--hairline));
  animation: sk-node-pulse 2.8s var(--ease-out) infinite;
}
@keyframes sk-node-pulse {
  0%, 100% { box-shadow: 0 0 0 0 transparent; }
  50% { box-shadow: 0 0 0 1px color-mix(in srgb, var(--cobalt) 35%, transparent), 0 0 18px var(--cobalt-glow); }
}

.sk-node--practiced {
  border-color: color-mix(in srgb, var(--violet) 55%, var(--hairline));
  background:
    radial-gradient(90% 120% at 0% 50%, var(--violet-glow) 0%, transparent 65%),
    var(--card);
}

.sk-node--mastered {
  border-color: var(--cobalt);
  background:
    radial-gradient(120% 100% at 50% 0%, var(--cobalt-glow) 0%, transparent 70%),
    var(--elevated);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--cobalt) 50%, transparent), 0 0 22px var(--cobalt-glow), 0 0 48px -8px var(--cobalt);
}

.sk-node__ring { flex: none; width: 36px; height: 36px; }
.sk-node__ring circle { fill: none; }
.sk-node__ring .sk-ring-track { stroke: var(--hairline-strong); }
.sk-node--locked .sk-ring-track { stroke-dasharray: 2 3; }
.sk-node--unlocked .sk-ring-value { stroke: var(--cobalt); }
.sk-node--practiced .sk-ring-value { stroke: color-mix(in srgb, var(--violet) 75%, var(--text)); filter: drop-shadow(0 0 3px var(--violet)); }
.sk-node--mastered .sk-ring-value { stroke: var(--cobalt); filter: drop-shadow(0 0 4px var(--cobalt)); }
.sk-node__ring .sk-ring-glyph { fill: var(--text-dim); }
.sk-node--mastered .sk-ring-glyph { fill: var(--cobalt); }
.sk-node--practiced .sk-ring-glyph { fill: color-mix(in srgb, var(--violet) 70%, var(--text)); }
.sk-node--unlocked .sk-ring-glyph { fill: var(--text-muted); }

.sk-node__text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sk-node__label {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sk-node__meta { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); }
.sk-node--mastered .sk-node__meta { color: var(--cobalt); }

.sk-node .react-flow__handle {
  width: 6px; height: 6px; min-width: 0; min-height: 0;
  border: none; background: transparent; pointer-events: none;
}

.sk-launch {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-1);
  background: var(--elevated);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-pill);
  box-shadow: 0 10px 30px -10px rgba(0, 0, 0, 0.8), 0 0 18px var(--cobalt-glow);
  white-space: nowrap;
  font-family: var(--font-sans);
}
.sk-launch__btn {
  appearance: none;
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  padding: 4px 12px;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.sk-launch__btn--grind { background: var(--cobalt); color: var(--text); }
.sk-launch__btn--grind:hover { background: color-mix(in srgb, var(--cobalt) 85%, var(--text)); }
.sk-launch__btn--skip { background: transparent; color: var(--text-muted); border-color: var(--hairline-strong); }
.sk-launch__btn--skip:hover { color: var(--text); border-color: color-mix(in srgb, var(--violet) 60%, var(--hairline-strong)); background: var(--violet-glow); }

@media (prefers-reduced-motion: reduce) {
  .sk-node--unlocked { animation: none; box-shadow: 0 0 0 1px color-mix(in srgb, var(--cobalt) 30%, transparent); }
  .sk-node--interactive:hover { transform: none; }
}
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

const RING_R = 14;
const RING_C = 2 * Math.PI * RING_R;

function XpRing({ state, xp }: { state: SkillState; xp: number }) {
  const progress = state === "mastered" ? 1 : Math.min(1, Math.max(0, Number.isFinite(xp) ? xp : 0));
  const showValue = state !== "locked" && progress > 0;
  return (
    <svg className="sk-node__ring" viewBox="0 0 36 36" aria-hidden="true" focusable="false">
      <circle className="sk-ring-track" cx="18" cy="18" r={RING_R} strokeWidth="2.5" />
      {showValue && (
        <circle
          className="sk-ring-value"
          cx="18"
          cy="18"
          r={RING_R}
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={`${progress * RING_C} ${RING_C}`}
          transform="rotate(-90 18 18)"
        />
      )}
      {state === "locked" ? (
        <path
          className="sk-ring-glyph"
          d="M14.5 17v-2a3.5 3.5 0 0 1 7 0v2h.5a1 1 0 0 1 1 1v4.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V18a1 1 0 0 1 1-1h.5Zm1.6 0h3.8v-2a1.9 1.9 0 0 0-3.8 0v2Z"
        />
      ) : state === "mastered" ? (
        <path className="sk-ring-glyph" d="M18 11.5l1.9 4.1 4.4.5-3.3 3 .9 4.4-3.9-2.2-3.9 2.2.9-4.4-3.3-3 4.4-.5z" />
      ) : (
        <text
          className="sk-ring-glyph"
          x="18"
          y="18"
          textAnchor="middle"
          dominantBaseline="central"
          style={{ fontFamily: "var(--font-mono)", fontSize: 9, fontWeight: 700 }}
        >
          {Math.round(progress * 100)}
        </text>
      )}
    </svg>
  );
}

const STATE_LABEL: Record<SkillState, string> = {
  locked: "Locked",
  unlocked: "Unlocked",
  practiced: "Practiced",
  mastered: "Mastered",
};

function SkillNodeComponent({ id, data }: NodeProps<SkillFlowNode>) {
  const { skill } = data;
  const ctx = useContext(SkillTreeInteractionContext);
  const interactive = !ctx.readOnly;
  const open = interactive && ctx.openId === id;
  const grindRef = useRef<HTMLButtonElement>(null);
  const downAt = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (open && ctx.openedByKeyboard) grindRef.current?.focus();
  }, [open, ctx.openedByKeyboard]);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    downAt.current = { x: e.clientX, y: e.clientY };
  };

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!interactive) return;
    e.stopPropagation();
    const start = downAt.current;
    downAt.current = null;
    // A drag that pans the canvas must not toggle the launch strip.
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) return;
    ctx.toggle(id, false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!interactive) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      ctx.toggle(id, true);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      ctx.close(true);
    }
  };

  const onStripKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      ctx.close(true);
    }
  };

  const total = Math.max(0, skill.problemCount);
  const solved = Math.max(0, Math.min(skill.solvedCount, total || skill.solvedCount));
  const pct = Math.round((skill.state === "mastered" ? 1 : Math.min(1, Math.max(0, skill.xp))) * 100);
  const description = `${skill.label}. ${STATE_LABEL[skill.state]}. ${solved} of ${total} solved. ${pct}% toward mastery. Unlocks at Elo ${skill.minElo}.`;
  const classes = [
    "sk-node",
    `sk-node--${skill.state}`,
    interactive ? "sk-node--interactive" : "",
    open ? "sk-node--open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <div
        className={classes}
        data-skill-id={id}
        role={interactive ? "button" : "group"}
        tabIndex={interactive ? 0 : undefined}
        aria-label={description}
        aria-haspopup={interactive ? "true" : undefined}
        aria-expanded={interactive ? open : undefined}
        title={`${skill.label} — ${STATE_LABEL[skill.state]} · ${solved}/${total} solved · min Elo ${skill.minElo}`}
        onPointerDown={interactive ? onPointerDown : undefined}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <XpRing state={skill.state} xp={skill.xp} />
        <div className="sk-node__text">
          <span className="sk-node__label">{skill.label}</span>
          <span className="sk-node__meta">
            {solved}/{total}
            {skill.state === "locked" ? ` · ${skill.minElo}+` : ""}
          </span>
        </div>
      </div>
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
      {interactive && (
        <NodeToolbar nodeId={id} isVisible={open} position={Position.Bottom} offset={8}>
          <div
            className="sk-launch nodrag nopan nowheel"
            role="toolbar"
            aria-label={`Launch ${skill.label}`}
            onKeyDown={onStripKeyDown}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              ref={grindRef}
              type="button"
              className="sk-launch__btn sk-launch__btn--grind"
              onClick={(e) => {
                e.stopPropagation();
                ctx.launch(id, "grind");
              }}
            >
              Grind Skill
            </button>
            <button
              type="button"
              className="sk-launch__btn sk-launch__btn--skip"
              onClick={(e) => {
                e.stopPropagation();
                ctx.launch(id, "skip");
              }}
            >
              Attempt Skill-Skip
            </button>
          </div>
        </NodeToolbar>
      )}
    </>
  );
}

const SkillNode = memo(SkillNodeComponent);
SkillNode.displayName = "SkillNode";
export default SkillNode;
