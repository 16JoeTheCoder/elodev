import { apiError, type Env, type RouteHandler } from "./env";
import { verifyAccess } from "./auth/cf_access";
import { handleAuth } from "./routes/auth";
import { handleSyncClaim } from "./routes/sync_claim";
import { handleLeaderboard } from "./routes/leaderboard";
import { handleProfile } from "./routes/profile";
import { handleBadges } from "./routes/badges";
import { handlePacks } from "./routes/packs";
import { handleAdmin } from "./routes/admin";
import { handleMcp } from "./mcp/server";

const PUBLIC_ROUTES: RouteHandler[] = [
  handleAuth,
  handleSyncClaim,
  handleLeaderboard,
  handleProfile,
  handleBadges,
  handlePacks,
];

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};

/** Pages that bypass the Worker get the same headers from apps/web/public/_headers; keep the two in step. */
const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";

function harden(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  if ((out.headers.get("content-type") ?? "").includes("text/html") && !out.headers.has("content-security-policy"))
    out.headers.set("content-security-policy", HTML_CSP);
  return out;
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === "/mcp" || path.startsWith("/mcp/")) return handleMcp(req, env, ctx);

  if (path === "/admin" || path.startsWith("/admin/") || path.startsWith("/api/admin/")) {
    const identity = await verifyAccess(req, env);
    // Service tokens are for /mcp only: an agent must not approve its own work or set the PIN.
    if (!identity || identity.type !== "user") {
      return path.startsWith("/api/")
        ? apiError(401, "unauthorized", "valid Cf-Access-Jwt-Assertion required")
        : new Response("401 — Cloudflare Access required", {
            status: 401,
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
          });
    }
    if (path.startsWith("/api/admin/")) {
      const res = await handleAdmin(req, env, ctx, url, identity);
      return res ?? apiError(404, "not_found");
    }
    if (req.method !== "GET" && req.method !== "HEAD") return apiError(405, "method_not_allowed");
    // "/" rather than "/index.html": static assets redirect the latter to "/".
    const page = await env.ASSETS.fetch(new Request(new URL("/", url), { method: req.method }));
    const res = new Response(page.body, page);
    res.headers.set("cache-control", "no-store");
    return res;
  }

  for (const handler of PUBLIC_ROUTES) {
    const res = await handler(req, env, ctx, url);
    if (res) return res;
  }

  if (path.startsWith("/api/") || path.startsWith("/badge/")) return apiError(404, "not_found");
  return env.ASSETS.fetch(req);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return harden(await route(req, env, ctx));
    } catch (err) {
      console.error("unhandled", err instanceof Error ? err.message : "unknown");
      return harden(apiError(500, "internal_error"));
    }
  },
} satisfies ExportedHandler<Env>;
