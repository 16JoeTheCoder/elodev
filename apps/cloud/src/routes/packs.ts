import type { DownloadInfo, PackRelease, RemotePackIndex } from "@elodev/contracts";
import { apiError, json, type Env, type RouteHandler } from "../env";

export const PACK_ID = "elodev-core";
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export interface PackReleaseRow {
  version: string;
  sha256: string;
  r2_key: string;
  size_bytes: number;
  problem_count: number;
  release_notes: string;
  is_active: number;
  published_at: number;
  published_by: string;
}

export function toPackRelease(r: PackReleaseRow): PackRelease {
  return {
    version: r.version,
    sha256: r.sha256,
    r2Key: r.r2_key,
    problemCount: r.problem_count,
    releaseNotes: r.release_notes,
    isActive: r.is_active === 1,
    publishedAt: new Date(r.published_at).toISOString(),
  };
}

export async function getActiveRelease(env: Env): Promise<PackReleaseRow | null> {
  return env.DB.prepare("SELECT * FROM pack_releases WHERE is_active = 1 LIMIT 1").first<PackReleaseRow>();
}

export async function listReleases(env: Env): Promise<PackRelease[]> {
  const { results } = await env.DB.prepare("SELECT * FROM pack_releases ORDER BY published_at DESC").all<PackReleaseRow>();
  return (results ?? []).map(toPackRelease);
}

// ───────────────────────────── GitHub downloads ─────────────────────────────

interface GhAsset {
  name: string;
  browser_download_url: string;
}

function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m) out.set(m[2]!.trim().split("/").pop()!, m[1]!.toLowerCase());
  }
  return out;
}

/** The API response is data: only follow it to GitHub's own hosts. */
function isGithubUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return protocol === "https:" && (hostname === "github.com" || hostname.endsWith(".githubusercontent.com"));
}

async function fetchDownloadInfo(env: Env): Promise<DownloadInfo> {
  const repo = env.GITHUB_REPO;
  const fallback: DownloadInfo = { version: null, exe: null, deb: null, releaseUrl: `https://github.com/${repo}/releases/latest` };
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { "user-agent": "elodev-worker", accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return downloadsFromSums(repo, fallback);
    const rel = (await res.json()) as { tag_name?: string; html_url?: string; assets?: GhAsset[] };
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const exe = assets.find((a) => /-setup\.exe$/i.test(a.name)) ?? assets.find((a) => /\.exe$/i.test(a.name));
    const deb = assets.find((a) => /amd64\.deb$/i.test(a.name)) ?? assets.find((a) => /\.deb$/i.test(a.name));
    const sumsAsset = assets.find((a) => /^SHA256SUMS(\.txt)?$/i.test(a.name));
    let sums = new Map<string, string>();
    if (sumsAsset && isGithubUrl(sumsAsset.browser_download_url)) {
      try {
        const s = await fetch(sumsAsset.browser_download_url, {
          headers: { "user-agent": "elodev-worker" },
          signal: AbortSignal.timeout(8000),
        });
        if (s.ok) sums = parseSums(await s.text());
      } catch {
        /* checksums optional */
      }
    }
    return {
      version: typeof rel.tag_name === "string" ? rel.tag_name.replace(/^v/, "") : null,
      exe: exe ? { url: exe.browser_download_url, sha256: sums.get(exe.name) ?? null } : null,
      deb: deb ? { url: deb.browser_download_url, sha256: sums.get(deb.name) ?? null } : null,
      releaseUrl: typeof rel.html_url === "string" ? rel.html_url : fallback.releaseUrl,
    };
  } catch {
    return downloadsFromSums(repo, fallback);
  }
}

/** The API is rate-limited per IP and Workers share IPs; the release's own SHA256SUMS.txt is not. */
async function downloadsFromSums(repo: string, fallback: DownloadInfo): Promise<DownloadInfo> {
  const base = `https://github.com/${repo}/releases/latest/download/`;
  try {
    const res = await fetch(`${base}SHA256SUMS.txt`, {
      headers: { "user-agent": "elodev-worker" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return fallback;
    const sums = [...parseSums(await res.text())];
    const exe = sums.find(([name]) => /-setup\.exe$/i.test(name));
    const deb = sums.find(([name]) => /\.deb$/i.test(name));
    const asset = (e: [string, string] | undefined) => (e ? { url: base + encodeURIComponent(e[0]), sha256: e[1] } : null);
    return {
      ...fallback,
      version: /_(\d+(?:\.\d+)+)_/.exec((exe ?? deb)?.[0] ?? "")?.[1] ?? null,
      exe: asset(exe),
      deb: asset(deb),
    };
  } catch {
    return fallback;
  }
}

// ───────────────────────────── handler ─────────────────────────────

export const handlePacks: RouteHandler = async (req, env, ctx, url) => {
  const path = url.pathname;
  const isPackPath = path.startsWith("/api/packs/") || path === "/api/downloads";
  if (!isPackPath) return null;
  if (req.method !== "GET" && req.method !== "HEAD") return apiError(405, "method_not_allowed");

  if (path === "/api/packs/manifest.json") {
    const active = await getActiveRelease(env);
    if (!active) return apiError(404, "no_active_pack");
    const out: RemotePackIndex = {
      packId: PACK_ID,
      activeVersion: active.version,
      sha256: active.sha256,
      url: `${env.PUBLIC_ORIGIN}/api/packs/download/${encodeURIComponent(active.version)}`,
      sizeBytes: active.size_bytes,
      problemCount: active.problem_count,
      publishedAt: new Date(active.published_at).toISOString(),
      releaseNotes: active.release_notes,
    };
    return json(out, { headers: { "cache-control": "public, max-age=60" } });
  }

  if (path === "/api/packs/releases") {
    return json(await listReleases(env), { headers: { "cache-control": "public, max-age=60" } });
  }

  const dl = /^\/api\/packs\/download\/([^/]+)$/.exec(path);
  if (dl) {
    let version: string;
    try {
      version = decodeURIComponent(dl[1]!);
    } catch {
      return apiError(400, "invalid_version");
    }
    if (!SEMVER_RE.test(version)) return apiError(400, "invalid_version");
    const rel = await env.DB.prepare("SELECT * FROM pack_releases WHERE version = ?1").bind(version).first<PackReleaseRow>();
    if (!rel) return apiError(404, "release_not_found");
    const etag = `"${rel.sha256}"`;
    const immutable = "public, max-age=31536000, immutable";
    if ((req.headers.get("if-none-match") ?? "").split(",").map((s) => s.trim()).includes(etag)) {
      return new Response(null, { status: 304, headers: { etag, "cache-control": immutable } });
    }
    const obj = req.method === "HEAD" ? await env.R2_PACKS_BUCKET.head(rel.r2_key) : await env.R2_PACKS_BUCKET.get(rel.r2_key);
    if (!obj) return apiError(404, "pack_object_missing");
    const headers = new Headers({
      "content-type": "application/zip",
      etag,
      "cache-control": immutable,
      "content-length": String(obj.size),
      "content-disposition": `attachment; filename="${PACK_ID}-${version}.zip"`,
      "x-content-sha256": rel.sha256,
    });
    const body = "body" in obj ? (obj as R2ObjectBody).body : null;
    return new Response(body, { status: 200, headers });
  }

  if (path === "/api/downloads") {
    const cache = caches.default;
    const key = new Request(`${env.PUBLIC_ORIGIN}/__cache/api/downloads/v1`, { method: "GET" });
    const hit = await cache.match(key);
    if (hit) return new Response(hit.body, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" } });
    const info = await fetchDownloadInfo(env);
    const body = JSON.stringify(info);
    if (info.version !== null) {
      ctx.waitUntil(
        cache.put(key, new Response(body, { headers: { "content-type": "application/json", "cache-control": "public, max-age=600" } })),
      );
    }
    return new Response(body, {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": info.version ? "public, max-age=300" : "no-store" },
    });
  }

  return apiError(404, "not_found");
};
