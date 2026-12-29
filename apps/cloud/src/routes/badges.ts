import { titleFor, type EloTitle } from "@elodev/contracts";
import { apiError, type RouteHandler } from "../env";

const CACHE_CONTROL = "public, max-age=300, s-maxage=300";

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    // strip XML-illegal control chars
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

interface BadgeSubject {
  handle: string;
  elo: number | null;
  title: EloTitle | "Unrated";
  mastered: number;
  provisional: boolean;
}

/** Rough Inter-ish width estimate for layout (no font metrics in Workers). */
function textWidth(s: string, size: number, bold = false): number {
  return Math.ceil(s.length * size * (bold ? 0.62 : 0.56));
}

function defs(id: string): string {
  return `<defs>
    <linearGradient id="${id}bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0C0C12"/><stop offset="1" stop-color="#050507"/>
    </linearGradient>
    <linearGradient id="${id}ac" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#60A5FA"/><stop offset="1" stop-color="#3B82F6"/>
    </linearGradient>
    <radialGradient id="${id}glow" cx="0.5" cy="0" r="0.8">
      <stop offset="0" stop-color="#3B82F6" stop-opacity="0.35"/><stop offset="1" stop-color="#3B82F6" stop-opacity="0"/>
    </radialGradient>
  </defs>`;
}

export function renderCardSvg(s: BadgeSubject): string {
  const W = 360;
  const H = 120;
  const elo = s.elo === null ? "—" : `${s.elo}${s.provisional ? "?" : ""}`;
  const handle = xmlEscape(`@${s.handle}`);
  const title = xmlEscape(s.title);
  const label = xmlEscape(`Elodev rating for @${s.handle}: ${elo} ${s.title}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">
  <title>${label}</title>
  ${defs("c")}
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="16" fill="url(#cbg)" stroke="#FFFFFF" stroke-opacity="0.08"/>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="16" fill="url(#cglow)"/>
  <rect x="20" y="20" width="4" height="80" rx="2" fill="url(#cac)"/>
  <text x="40" y="38" fill="#94A3B8" font-family="Inter,Segoe UI,Helvetica,Arial,sans-serif" font-size="12" font-weight="600" letter-spacing="1.5">ELODEV · ${handle}</text>
  <text x="40" y="84" fill="#F8FAFC" font-family="JetBrains Mono,Consolas,monospace" font-size="40" font-weight="700">${xmlEscape(elo)}</text>
  <text x="${W - 20}" y="62" text-anchor="end" fill="url(#cac)" font-family="Inter,Segoe UI,Helvetica,Arial,sans-serif" font-size="18" font-weight="700">${title}</text>
  <text x="${W - 20}" y="86" text-anchor="end" fill="#94A3B8" font-family="Inter,Segoe UI,Helvetica,Arial,sans-serif" font-size="12">${s.mastered} syntax mastered</text>
</svg>`;
}

export function renderPillSvg(s: BadgeSubject): string {
  const left = "elodev";
  const right = s.elo === null ? "unrated" : `${s.elo}${s.provisional ? "?" : ""} ${s.title} · ${s.mastered} mastered`;
  const lw = textWidth(left, 11, true) + 20;
  const rw = textWidth(right, 11) + 20;
  const W = lw + rw;
  const H = 24;
  const label = xmlEscape(`Elodev @${s.handle}: ${right}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">
  <title>${label}</title>
  ${defs("p")}
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="url(#pbg)" stroke="#FFFFFF" stroke-opacity="0.1"/>
  <rect x="0" y="0" width="${lw}" height="${H}" rx="12" fill="url(#pac)"/>
  <rect x="${lw - 12}" y="0" width="12" height="${H}" fill="url(#pac)"/>
  <text x="${lw / 2}" y="16" text-anchor="middle" fill="#F8FAFC" font-family="Inter,Segoe UI,Helvetica,Arial,sans-serif" font-size="11" font-weight="700">${left}</text>
  <text x="${lw + rw / 2}" y="16" text-anchor="middle" fill="#F8FAFC" font-family="Inter,Segoe UI,Helvetica,Arial,sans-serif" font-size="11">${xmlEscape(right)}</text>
</svg>`;
}

const STYLES = ["card", "pill"] as const;

function badgeCacheKey(origin: string, handle: string, style: (typeof STYLES)[number]): Request {
  return new Request(`${origin}/badge/${encodeURIComponent(handle)}.svg?style=${style}`, { method: "GET" });
}

export const badgeCacheKeys = (origin: string, handle: string) => STYLES.map((style) => badgeCacheKey(origin, handle, style));

export const handleBadges: RouteHandler = async (req, env, ctx, url) => {
  const m = /^\/badge\/([^/]+)\.svg$/.exec(url.pathname);
  if (!m) return null;
  if (req.method !== "GET" && req.method !== "HEAD") return apiError(405, "method_not_allowed");

  const style = url.searchParams.get("style") === "pill" ? "pill" : "card";
  let handle: string;
  try {
    handle = decodeURIComponent(m[1]!).toLowerCase();
  } catch {
    handle = "";
  }
  const cacheKey = badgeCacheKey(url.origin, handle, style);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const validHandle = /^[a-z0-9_-]{3,24}$/.test(handle);
  const row = validHandle
    ? await env.DB.prepare("SELECT handle, visible_elo, provisional, mastered_count, title FROM users WHERE handle = ?1")
        .bind(handle)
        .first<{ handle: string; visible_elo: number; provisional: number; mastered_count: number; title: string }>()
    : null;

  const subject: BadgeSubject = row
    ? {
        handle: row.handle,
        elo: row.visible_elo,
        title: (row.title as EloTitle) || titleFor(row.visible_elo),
        mastered: row.mastered_count,
        provisional: row.provisional === 1,
      }
    : { handle: validHandle ? handle : "unknown", elo: null, title: "Unrated", mastered: 0, provisional: false };

  const svg = style === "pill" ? renderPillSvg(subject) : renderCardSvg(subject);
  const res = new Response(svg, {
    status: row ? 200 : 404,
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      // A 404 is not cached: the handle may be claimed a moment later.
      "cache-control": row ? CACHE_CONTROL : "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
  if (row) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
};
