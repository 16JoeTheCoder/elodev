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
  const locked = skill.state === "locked";
  const firstActionRef = useRef<HTMLButtonElement>(null);
  const downAt = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (open && ctx.openedByKeyboard) firstActionRef.current?.focus();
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
            {/* Locked skills hide Grind Skill: a passed skill-skip is the only bypass
                that unlocks the branch, and the backend rejects locked grind requests. */}
            {!locked && (
              <button
                ref={firstActionRef}
                type="button"
                className="sk-launch__btn sk-launch__btn--grind"
                onClick={(e) => {
                  e.stopPropagation();
                  ctx.launch(id, "grind");
                }}
              >
                Grind Skill
              </button>
            )}
            <button
              ref={locked ? firstActionRef : undefined}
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
