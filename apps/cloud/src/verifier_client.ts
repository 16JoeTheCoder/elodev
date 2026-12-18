import { VERIFY_BATCH_MAX, type BatchVerifyItem, type BatchVerifyResponse, type BatchVerifyResult } from "@elodev/contracts";
import type { Env } from "./env";

const REQUEST_TIMEOUT_MS = 60_000; // 10 items, two at a time, 5 s each, plus queueing
const PARALLEL_CHUNKS = 2;
const OUTPUT_MAX = 4096;

function failure(id: string, error: string): BatchVerifyResult {
  return { id, passed: false, passedCount: 0, totalCount: 0, durationMs: 0, timedOut: false, error, output: "" };
}

function sanitize(raw: unknown, id: string): BatchVerifyResult {
  const r = (raw ?? {}) as Partial<BatchVerifyResult>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const totalCount = num(r.totalCount);
  const passedCount = Math.min(num(r.passedCount), totalCount);
  const error = typeof r.error === "string" && r.error ? r.error.slice(0, 500) : null;
  const timedOut = r.timedOut === true;
  return {
    id,
    passed: r.passed === true && !timedOut && error === null && totalCount > 0 && passedCount === totalCount,
    passedCount,
    totalCount,
    durationMs: num(r.durationMs),
    timedOut,
    error,
    output: typeof r.output === "string" ? r.output.slice(0, OUTPUT_MAX) : "",
  };
}

async function verifyChunk(env: Env, chunk: BatchVerifyItem[]): Promise<BatchVerifyResult[]> {
  const base = (env.FLY_SANDBOX_URL ?? "").replace(/\/+$/, "");
  if (!base || !env.SANDBOX_SECRET) return chunk.map((i) => failure(i.id, "sandbox_unavailable"));
  try {
    const res = await fetch(`${base}/verify-batch`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-sandbox-secret": env.SANDBOX_SECRET },
      body: JSON.stringify({ items: chunk }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return chunk.map((i) => failure(i.id, "sandbox_unavailable"));
    const data = (await res.json()) as Partial<BatchVerifyResponse>;
    const byId = new Map<string, unknown>();
    for (const r of Array.isArray(data.results) ? data.results : []) {
      if (r && typeof (r as BatchVerifyResult).id === "string") byId.set((r as BatchVerifyResult).id, r);
    }
    return chunk.map((i) => (byId.has(i.id) ? sanitize(byId.get(i.id), i.id) : failure(i.id, "missing_result")));
  } catch {
    return chunk.map((i) => failure(i.id, "sandbox_unavailable"));
  }
}

/** Verifies items against the Fly.io sandbox in chunks of VERIFY_BATCH_MAX. Never throws; order preserved. */
export async function verifyBatch(env: Env, items: BatchVerifyItem[]): Promise<BatchVerifyResult[]> {
  const chunks: BatchVerifyItem[][] = [];
  for (let i = 0; i < items.length; i += VERIFY_BATCH_MAX) chunks.push(items.slice(i, i + VERIFY_BATCH_MAX));
  const results: BatchVerifyResult[][] = new Array(chunks.length);
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const idx = next++;
      results[idx] = await verifyChunk(env, chunks[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, chunks.length) }, worker));
  return results.flat();
}
