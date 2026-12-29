import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env } from "../env";

export interface AccessIdentity {
  sub: string;
  email: string | null;
  type: "user" | "service";
  commonName: string | null;
}

type RemoteJwks = ReturnType<typeof createRemoteJWKSet>;

/** Module-level JWKS cache keyed by team issuer (jose caches keys + cooldown internally). */
const jwksByIssuer = new Map<string, RemoteJwks>();

function jwksFor(issuer: string): RemoteJwks {
  let jwks = jwksByIssuer.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), {
      timeoutDuration: 5000,
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
    });
    jwksByIssuer.set(issuer, jwks);
  }
  return jwks;
}

const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/** The bypass only works for a Worker configured with a local origin, so a leaked var cannot open production. */
export function devBypass(env: Env): boolean {
  return env.DEV_BYPASS_ACCESS === "true" && LOCAL_ORIGIN_RE.test(env.PUBLIC_ORIGIN);
}

/**
 * Verifies the Cloudflare Access application token. Fails closed: returns null on
 * missing header/config, JWKS failure, bad signature, wrong issuer/audience, expiry.
 */
export async function verifyAccess(req: Request, env: Env): Promise<AccessIdentity | null> {
  try {
    if (devBypass(env)) {
      return { sub: "dev", email: "dev@localhost", type: "user", commonName: null };
    }
    const token = req.headers.get("Cf-Access-Jwt-Assertion");
    if (!token || !env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) return null;
    const domain = env.CF_ACCESS_TEAM_DOMAIN.trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "");
    if (!domain) return null;
    const issuer = `https://${domain}`;
    const { payload } = await jwtVerify(token, jwksFor(issuer), {
      issuer,
      audience: env.CF_ACCESS_AUD,
      algorithms: ["RS256"],
    });
    const email = typeof payload.email === "string" && payload.email.length > 0 ? payload.email : null;
    const commonName =
      typeof payload["common_name"] === "string" && (payload["common_name"] as string).length > 0
        ? (payload["common_name"] as string)
        : null;
    const sub = typeof payload.sub === "string" ? payload.sub : "";
    if (email === null && commonName !== null) {
      return { sub: sub || commonName, email: null, type: "service", commonName };
    }
    if (!sub && email === null) return null;
    return { sub: sub || (email as string), email, type: "user", commonName };
  } catch {
    return null;
  }
}
