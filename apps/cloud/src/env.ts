/** Worker bindings + vars + secrets (frozen). See wrangler.jsonc. */
export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  R2_PACKS_BUCKET: R2Bucket;
  // vars
  PUBLIC_ORIGIN: string;
  SANDBOX_URL: string;
  GITHUB_REPO: string;
  DEV_BYPASS_ACCESS?: string;
  // account-specific (wrangler secret put)
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  SANDBOX_SHARED_SECRET: string;
  /** Access service token for SANDBOX_URL; sent only when both are set. */
  SANDBOX_CF_ACCESS_ID?: string;
  SANDBOX_CF_ACCESS_SECRET?: string;
  ADMIN_MCP_TOKEN: string;
  PIN_ATTEMPT_PEPPER: string;
  CF_ACCESS_SERVICE_CLIENT_ID?: string;
}

/** Every route module exports handlers of this shape; return null when the path is not theirs. */
export type RouteHandler = (req: Request, env: Env, ctx: ExecutionContext, url: URL) => Promise<Response | null>;

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function apiError(status: number, error: string, detail?: string): Response {
  return json(detail ? { error, detail } : { error }, { status });
}
