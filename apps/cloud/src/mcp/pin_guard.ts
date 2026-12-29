import type { PinStatus } from "@elodev/contracts";
import type { Env } from "../env";
import { bytesToHex, constantTimeEqual, hexToBytes, sha256Hex } from "../auth/crypto";

const SETTINGS_KEY = "mcp_pin";
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BITS = 256;
const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
export const PIN_RE = /^[0-9]{6,8}$/;

interface SettingsRow {
  pin_hash: string | null;
  pin_salt: string | null;
  pin_enabled: number;
  updated_at: number;
}

async function derive(pin: string, salt: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    key,
    HASH_BITS,
  );
  return new Uint8Array(bits);
}

async function readSettings(env: Env): Promise<SettingsRow | null> {
  return env.DB.prepare("SELECT pin_hash, pin_salt, pin_enabled, updated_at FROM admin_settings WHERE key = ?1")
    .bind(SETTINGS_KEY)
    .first<SettingsRow>();
}

function toStatus(row: SettingsRow | null): PinStatus {
  if (!row) return { configured: false, enabled: false, updatedAt: null };
  return {
    configured: !!row.pin_hash && !!row.pin_salt,
    enabled: row.pin_enabled === 1,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function getPinStatus(env: Env): Promise<PinStatus> {
  return toStatus(await readSettings(env));
}

/** Sets/rotates the agent force-publish PIN (6–8 digits). Throws Error("invalid_pin_format") otherwise. */
export async function setPin(env: Env, pin: string): Promise<PinStatus> {
  if (typeof pin !== "string" || !PIN_RE.test(pin)) throw new Error("invalid_pin_format");
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await derive(pin, salt);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_settings (key, pin_hash, pin_salt, pin_enabled, updated_at) VALUES (?1, ?2, ?3, 1, ?4)
       ON CONFLICT(key) DO UPDATE SET pin_hash = excluded.pin_hash, pin_salt = excluded.pin_salt, updated_at = excluded.updated_at`,
    ).bind(SETTINGS_KEY, bytesToHex(hash), bytesToHex(salt), now),
    env.DB.prepare("DELETE FROM pin_attempts"),
  ]);
  return getPinStatus(env);
}

/** Throws Error("pin_not_configured") when arming before any PIN was set. */
export async function setPinEnabled(env: Env, enabled: boolean): Promise<PinStatus> {
  if (enabled) {
    const armed = await env.DB.prepare(
      "UPDATE admin_settings SET pin_enabled = 1, updated_at = ?2 WHERE key = ?1 AND pin_hash IS NOT NULL AND pin_salt IS NOT NULL",
    )
      .bind(SETTINGS_KEY, Date.now())
      .run();
    if ((armed.meta.changes ?? 0) !== 1) throw new Error("pin_not_configured");
    return getPinStatus(env);
  }
  await env.DB.prepare(
    `INSERT INTO admin_settings (key, pin_hash, pin_salt, pin_enabled, updated_at) VALUES (?1, NULL, NULL, 0, ?2)
     ON CONFLICT(key) DO UPDATE SET pin_enabled = excluded.pin_enabled, updated_at = excluded.updated_at`,
  )
    .bind(SETTINGS_KEY, Date.now())
    .run();
  return getPinStatus(env);
}

export async function resetLockouts(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM pin_attempts").run();
}

/** One shared counter for all MCP callers: a per-IP key could be rotated to get unlimited attempts. */
export async function pinKeyFor(env: Env): Promise<string> {
  return `mcp:${await sha256Hex(`${env.ADMIN_MCP_TOKEN ?? ""}:${env.PIN_ATTEMPT_PEPPER ?? ""}`)}`;
}

/** Counts an attempt before the PIN is checked, so parallel guesses cannot pass the limit. Null = locked out. */
async function reserveAttempt(env: Env, key: string, now: number): Promise<number | null> {
  const row = await env.DB.prepare(
    `INSERT INTO pin_attempts (ip_hash, failures, locked_until) VALUES (?1, 1, 0)
     ON CONFLICT(ip_hash) DO UPDATE SET
       failures = CASE WHEN pin_attempts.failures >= ?2 THEN 1 ELSE pin_attempts.failures + 1 END,
       locked_until = CASE WHEN pin_attempts.failures + 1 = ?2 THEN ?3 ELSE 0 END
     WHERE pin_attempts.locked_until <= ?4
     RETURNING failures`,
  )
    .bind(key, MAX_FAILURES, now + LOCKOUT_MS, now)
    .first<{ failures: number }>();
  return row?.failures ?? null;
}

/** Never logs or echoes the PIN or its hash. */
export async function verifyPin(env: Env, pin: string, key: string): Promise<{ ok: boolean; locked: boolean; reason: string }> {
  const settings = await readSettings(env);
  if (!settings || !settings.pin_hash || !settings.pin_salt) return { ok: false, locked: false, reason: "pin_not_configured" };
  if (settings.pin_enabled !== 1) return { ok: false, locked: false, reason: "pin_disarmed" };

  // Something that cannot be a PIN is not a guess: counting it would let junk input lock everyone out.
  if (typeof pin !== "string" || !PIN_RE.test(pin)) return { ok: false, locked: false, reason: "invalid_pin" };
  const attempt = await reserveAttempt(env, key, Date.now());
  if (attempt === null) return { ok: false, locked: true, reason: "locked_out" };

  const candidate = await derive(pin, hexToBytes(settings.pin_salt));
  if (!constantTimeEqual(candidate, hexToBytes(settings.pin_hash))) {
    const locked = attempt >= MAX_FAILURES;
    return { ok: false, locked, reason: locked ? "locked_out" : "invalid_pin" };
  }
  await env.DB.prepare("DELETE FROM pin_attempts WHERE ip_hash = ?1").bind(key).run();
  return { ok: true, locked: false, reason: "ok" };
}
