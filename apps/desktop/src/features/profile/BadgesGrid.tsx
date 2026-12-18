import type { CSSProperties } from "react";
import type { BadgeData, BadgeTier } from "@elodev/contracts";

const STYLE_ID = "elodev-badges-grid-styles";
const STYLES = `
.bg { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(72px, 1fr)); gap: var(--space-3) var(--space-2); }
.bg__item { display: flex; flex-direction: column; align-items: center; gap: 6px; text-align: center; outline: none; border-radius: var(--radius-control); padding: 4px 2px; }
.bg__item:focus-visible { box-shadow: 0 0 0 2px var(--cobalt); }
.bg__medal { width: 56px; height: 56px; transition: transform var(--dur-fast) var(--ease-out), filter var(--dur-med) var(--ease-out); }
.bg__item:hover .bg__medal { transform: translateY(-2px); }
.bg__item--locked .bg__medal { filter: grayscale(0.85) brightness(0.7); }
.bg__item--earned .bg__medal { filter: drop-shadow(0 0 8px var(--bg-glow)); }
.bg__label { font-size: 11px; line-height: 1.25; color: var(--text-muted); max-width: 84px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.bg__item--earned .bg__label { color: var(--text); }
.bg__empty { color: var(--text-dim); font-size: 12.5px; margin: 0; }
@media (prefers-reduced-motion: reduce) { .bg__item:hover .bg__medal { transform: none; } }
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

/** Tier palette derived from tokens: bronze/silver/gold/cobalt. */
const TIER: Record<BadgeTier, { base: string; light: string; glow: string; name: string }> = {
  bronze: {
    base: "color-mix(in srgb, var(--warn) 55%, var(--fail))",
    light: "color-mix(in srgb, var(--warn) 60%, var(--text))",
    glow: "color-mix(in srgb, var(--warn) 35%, transparent)",
    name: "Bronze",
  },
  silver: {
    base: "var(--text-muted)",
    light: "var(--text)",
    glow: "color-mix(in srgb, var(--text-muted) 35%, transparent)",
    name: "Silver",
  },
  gold: {
    base: "var(--warn)",
    light: "color-mix(in srgb, var(--warn) 45%, var(--text))",
    glow: "color-mix(in srgb, var(--warn) 45%, transparent)",
    name: "Gold",
  },
  cobalt: {
    base: "var(--cobalt)",
    light: "color-mix(in srgb, var(--cobalt) 45%, var(--text))",
    glow: "var(--cobalt-glow)",
    name: "Cobalt",
  },
};

// Rounded hexagon (pointy-top) centred in a 56×56 box.
const HEX = "M28 5.5c1.2 0 2.3.3 3.3.9l14.4 8.3c2 1.2 3.3 3.3 3.3 5.7v16.6c0 2.4-1.3 4.5-3.3 5.7L31.3 51c-2 1.2-4.6 1.2-6.6 0L10.3 42.7C8.3 41.5 7 39.4 7 37V20.4c0-2.4 1.3-4.5 3.3-5.7L24.7 6.4c1-.6 2.1-.9 3.3-.9Z";
const INNER_HEX =
  "M28 11.5c.8 0 1.5.2 2.2.6l10.6 6.1c1.4.8 2.2 2.2 2.2 3.8v12.2c0 1.6-.8 3-2.2 3.8l-10.6 6.1c-1.4.8-3 .8-4.4 0l-10.6-6.1c-1.4-.8-2.2-2.2-2.2-3.8V22c0-1.6.8-3 2.2-3.8l10.6-6.1c.7-.4 1.4-.6 2.2-.6Z";
const RING_R = 26.5;
const RING_C = 2 * Math.PI * RING_R;

function initials(label: string): string {
  const words = label
    .replace(/[^A-Za-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "★";
  const digits = words.find((w) => /^\d+$/.test(w));
  if (digits) return digits.length > 3 ? `${digits.slice(0, -3)}k` : digits;
  const [a = "", b = ""] = words;
  return (b ? `${a.charAt(0)}${b.charAt(0)}` : a.slice(0, 2)).toUpperCase();
}

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function Medal({ badge }: { badge: BadgeData }) {
  const tier = TIER[badge.tier] ?? TIER.bronze;
  const progress = badge.earned ? 1 : Math.min(1, Math.max(0, Number.isFinite(badge.progress) ? badge.progress : 0));
  const gradId = `bg-grad-${badge.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const glyph = initials(badge.label);
  return (
    <svg className="bg__medal" viewBox="0 0 56 56" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: tier.light }} />
          <stop offset="1" style={{ stopColor: tier.base }} />
        </linearGradient>
      </defs>
      {!badge.earned && (
        <>
          <circle cx="28" cy="28" r={RING_R} style={{ fill: "none", stroke: "var(--hairline-strong)", strokeWidth: 2 }} />
          {progress > 0 && (
            <circle
              cx="28"
              cy="28"
              r={RING_R}
              transform="rotate(-90 28 28)"
              strokeDasharray={`${progress * RING_C} ${RING_C}`}
              strokeLinecap="round"
              style={{ fill: "none", stroke: tier.base, strokeWidth: 2 }}
            />
          )}
        </>
      )}
      <path
        d={HEX}
        style={
          badge.earned
            ? { fill: `url(#${gradId})`, stroke: tier.light, strokeWidth: 1 }
            : { fill: "var(--elevated)", stroke: "var(--hairline-strong)", strokeWidth: 1, strokeDasharray: "3 3" }
        }
        transform={badge.earned ? undefined : "translate(5.6 5.6) scale(0.8)"}
      />
      {badge.earned && <path d={INNER_HEX} style={{ fill: "var(--void)", opacity: 0.55 }} />}
      <text
        x="28"
        y="28.5"
        textAnchor="middle"
        dominantBaseline="central"
        style={{
          fill: badge.earned ? tier.light : "var(--text-dim)",
          fontFamily: "var(--font-mono)",
          fontSize: glyph.length > 2 ? 10 : 12,
          fontWeight: 700,
          letterSpacing: "0.02em",
        }}
      >
        {glyph}
      </text>
    </svg>
  );
}

export default function BadgesGrid(props: { badges: BadgeData[] }) {
  const { badges } = props;
  if (badges.length === 0) return <p className="bg__empty">No badges available yet.</p>;

  const sorted = [...badges].sort((a, b) => {
    if (a.earned !== b.earned) return a.earned ? -1 : 1;
    if (!a.earned) return b.progress - a.progress;
    return (b.earnedAt ?? "").localeCompare(a.earnedAt ?? "");
  });

  return (
    <ul className="bg" aria-label={`Badges: ${badges.filter((b) => b.earned).length} of ${badges.length} earned`}>
      {sorted.map((b) => {
        const tier = TIER[b.tier] ?? TIER.bronze;
        const pct = Math.round(Math.min(1, Math.max(0, b.progress)) * 100);
        const date = formatDate(b.earnedAt);
        const status = b.earned ? `Earned${date ? ` ${date}` : ""}` : `${pct}% progress`;
        const tooltip = `${b.label} · ${tier.name}\n${b.description}\n${status}`;
        return (
          <li
            key={b.id}
            className={`bg__item ${b.earned ? "bg__item--earned" : "bg__item--locked"}`}
            style={{ "--bg-glow": tier.glow } as CSSProperties}
            title={tooltip}
            tabIndex={0}
            aria-label={`${b.label}, ${tier.name} badge. ${b.description}. ${status}.`}
          >
            <Medal badge={b} />
            <span className="bg__label">{b.label}</span>
          </li>
        );
      })}
    </ul>
  );
}
