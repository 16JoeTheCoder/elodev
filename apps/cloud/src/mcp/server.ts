import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { verifyAccess } from "../auth/cf_access";
import { apiError, type Env } from "../env";
import { constantTimeEqualStrings } from "../auth/crypto";
import { pinKeyFor } from "./pin_guard";
import { registerTools } from "./tools";

async function authorized(req: Request, env: Env): Promise<boolean> {
  const header = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
  if (bearer && env.ADMIN_MCP_TOKEN && env.ADMIN_MCP_TOKEN.length >= 16) {
    if (await constantTimeEqualStrings(bearer, env.ADMIN_MCP_TOKEN)) return true;
  }
  if (req.headers.has("cf-access-jwt-assertion")) {
    const id = await verifyAccess(req, env);
    if (id && id.type === "service") {
      // Without a pinned client id every service token of the team would pass.
      if (!env.CF_ACCESS_SERVICE_CLIENT_ID) return false;
      return id.commonName !== null && (await constantTimeEqualStrings(id.commonName, env.CF_ACCESS_SERVICE_CLIENT_ID));
    }
  }
  return false;
}

/** Stateless admin MCP endpoint (Streamable HTTP, no Durable Objects). */
export async function handleMcp(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!(await authorized(req, env))) {
    const res = apiError(401, "unauthorized");
    res.headers.set("www-authenticate", 'Bearer realm="elodev-mcp"');
    return res;
  }
  const caller = { pinKey: await pinKeyFor(env) };
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "elodev-admin", version: "1.0.0" });
      registerTools(server, env, ctx, caller);
      return server;
    },
    { route: "/mcp", corsOptions: false },
  );
  return handler(req, env, ctx);
}
