import { apiError, type Env } from "../env";
import { sha256Hex } from "./crypto";

/**
 * Fixed-window limiter in D1. Counts this call and returns null while it is within `limit`,
 * otherwise the seconds until the window resets.
 */
export async function hitRateLimit(env: Env, bucket: string, limit: number, windowMs: number): Promise<number | null> {
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, count, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE WHEN rate_limits.reset_at <= ?3 THEN 1 ELSE rate_limits.count + 1 END,
       reset_at = CASE WHEN rate_limits.reset_at <= ?3 THEN excluded.reset_at ELSE rate_limits.reset_at END
     RETURNING count, reset_at`,
  )
    .bind(bucket, now + windowMs, now)
    .first<{ count: number; reset_at: number }>();
  if (!row || row.count <= limit) return null;
  return Math.max(1, Math.ceil((row.reset_at - now) / 1000));
}

export function rateLimited(retryAfterSeconds: number): Response {
  const res = apiError(429, "rate_limited", `try again in ${retryAfterSeconds}s`);
  res.headers.set("retry-after", String(retryAfterSeconds));
  res.headers.set("cache-control", "no-store");
  return res;
}

/** Peppered, so the table never holds a reversible address. */
export function clientIpHash(req: Request, env: Env): Promise<string> {
  return sha256Hex(`${req.headers.get("cf-connecting-ip") ?? "unknown"}:${env.PIN_ATTEMPT_PEPPER ?? ""}`);
}

/** Exclusive lease on `bucket`, or null when someone else holds it. It lapses by itself if the holder dies. */
export async function acquireLease(env: Env, bucket: string, ttlMs: number): Promise<(() => Promise<void>) | null> {
  const now = Date.now();
  const expires = now + ttlMs;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, count, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT(bucket) DO UPDATE SET reset_at = excluded.reset_at WHERE rate_limits.reset_at <= ?3
     RETURNING reset_at`,
  )
    .bind(bucket, expires, now)
    .first();
  if (!row) return null;
  return async () => {
    await env.DB.prepare("DELETE FROM rate_limits WHERE bucket = ?1 AND reset_at = ?2").bind(bucket, expires).run();
  };
}
