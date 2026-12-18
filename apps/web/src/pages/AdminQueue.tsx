import { Fragment, useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { API, type AdminQueueResponse, type ApiError, type PinStatus, type StagingItem } from "@elodev/contracts";

const CSS = `
.aq { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-4); align-items: start; }
.aq > * { min-width: 0; } .aq-wide { grid-column: 1 / -1; }
.aq h1 { margin: 0; font-size: 34px; letter-spacing: -0.03em; } .aq h2 { margin: 0 0 var(--space-3); font-size: 18px; }
.aq p { margin: 0 0 var(--space-3); color: var(--text-muted); }
.aq-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); flex-wrap: wrap; }
.aq-row { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.aq-btn { min-height: 34px; padding: 0 var(--space-3); border-radius: var(--radius-control); border: 1px solid var(--hairline-strong); background: var(--elevated); color: var(--text); font: 600 13px var(--font-sans); cursor: pointer; }
.aq-btn:hover:not(:disabled) { border-color: var(--cobalt); } .aq-btn:disabled { opacity: 0.45; cursor: default; }
.aq-btn.primary { background: var(--cobalt); border-color: var(--cobalt); color: var(--void); } .aq-btn.danger { border-color: var(--fail); color: var(--fail); }
.aq-scroll { overflow-x: auto; } .aq table { width: 100%; border-collapse: collapse; }
.aq th, .aq td { padding: 10px var(--space-3) 10px 0; text-align: left; vertical-align: top; }
.aq th { color: var(--text-dim); font-size: 12px; font-weight: 500; } .aq tbody tr.item { border-top: 1px solid var(--hairline); }
.aq td small { display: block; color: var(--text-dim); }
.aq pre { margin: 0 0 var(--space-3); padding: var(--space-3); max-height: 280px; overflow: auto; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.aq-form { display: grid; gap: var(--space-2); } .aq-form label { font-weight: 600; font-size: 13px; }
.aq input, .aq textarea, .aq select { width: 100%; min-height: 36px; padding: 8px var(--space-3); border-radius: var(--radius-control); border: 1px solid var(--hairline-strong); background: var(--void); color: var(--text); font: 14px var(--font-sans); }
.aq .aq-row input { width: auto; flex: 1 1 200px; }
.aq-list { list-style: none; margin: 0; padding: 0; } .aq-list li { padding: var(--space-3) 0; border-top: 1px solid var(--hairline); display: flex; gap: var(--space-3); align-items: center; justify-content: space-between; flex-wrap: wrap; }
.aq-note { padding: var(--space-3); } .aq-fail { color: var(--fail); }
@media (max-width: 860px) { .aq { grid-template-columns: 1fr; } }
`;

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(
    path,
    body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  );
  // Access answers an expired session with its login page rather than JSON.
  if (!(res.headers.get("content-type") ?? "").includes("application/json"))
    throw new Error("Your admin session expired. Reload the page to sign in again.");
  const data = (await res.json()) as T | ApiError;
  if (!res.ok) {
    const e = data as ApiError;
    throw new Error(
      res.status === 401 ? "You are not signed in to Cloudflare Access. Reload the page." : e.detail ? `${e.error}: ${e.detail}` : e.error,
    );
  }
  return data as T;
}

/** Two-step inline confirmation: no modal. */
function Confirm({ label, question, danger, disabled, onYes }: {
  label: string; question: string; danger?: boolean; disabled?: boolean; onYes: () => void;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button type="button" className={`aq-btn${danger ? " danger" : ""}`} disabled={disabled} onClick={() => setAsking(true)}>{label}</button>
    );
  return (
    <span className="aq-row" role="group" aria-label={question}>
      <span>{question}</span>
      <button type="button" className={`aq-btn ${danger ? "danger" : "primary"}`} autoFocus disabled={disabled}
        onClick={() => { setAsking(false); onYes(); }}>{label}</button>
      <button type="button" className="aq-btn" onClick={() => setAsking(false)}>Cancel</button>
    </span>
  );
}

type Run = (work: () => Promise<unknown>, done: string) => Promise<boolean>;

function StagingRows({ item, busy, run }: { item: StagingItem; busy: boolean; run: Run }) {
  const [open, setOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const r = item.verifyReport;
  const pending = item.status === "pending_review";
  const approved = item.status === "approved";
  const approve = (override: boolean) =>
    void run(() => call(API.adminApprove(item.id), { override }), `${item.problemId} approved. It ships with the next pack.`);

  return (
    <Fragment>
      <tr className="item">
        <td><b>{item.title}</b><small className="mono">{item.problemId} · {item.mode} · {item.skills.join(", ")}</small></td>
        <td className="mono">{item.elo}</td>
        <td>
          <span className={item.verifyPassed ? "text-pass" : "aq-fail"}>
            {item.verifyPassed ? "Passed" : "Failed"}{r ? ` ${r.passedCount}/${r.totalCount}` : ""}
          </span>
          <small><button type="button" className="aq-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide report" : "Show report"}</button></small>
        </td>
        <td>{item.submittedBy}<small>{new Date(item.createdAt).toLocaleString()}</small></td>
        <td>
          {!pending && !approved ? (
            <span className="pill">{item.status}</span>
          ) : rejecting ? (
            <form
              className="aq-row"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => call(API.adminReject(item.id), { reason: reason.trim() }), `${item.problemId} rejected.`);
              }}
            >
              <input aria-label="Reason for rejecting" placeholder="Reason" value={reason} maxLength={500} autoFocus onChange={(e) => setReason(e.target.value)} />
              <button type="submit" className="aq-btn danger" disabled={busy || !reason.trim()}>Reject</button>
              <button type="button" className="aq-btn" onClick={() => setRejecting(false)}>Cancel</button>
            </form>
          ) : (
            <div className="aq-row">
              {approved ? (
                <span className="pill">approved</span>
              ) : item.verifyPassed ? (
                <button type="button" className="aq-btn primary" disabled={busy} onClick={() => approve(false)}>Approve</button>
              ) : (
                <Confirm label="Approve anyway" question="Its solution failed the tests." danger disabled={busy} onYes={() => approve(true)} />
              )}
              <button type="button" className="aq-btn" disabled={busy} onClick={() => setRejecting(true)}>{approved ? "Withdraw" : "Reject"}</button>
            </div>
          )}
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5}>
            <pre className="elevated">
              {r
                ? `${r.passedCount}/${r.totalCount} tests in ${r.durationMs}ms${r.timedOut ? ", timed out" : ""}${r.error ? `\nerror: ${r.error}` : ""}\n\n${r.output || "(no output)"}`
                : "No verification report was stored."}
            </pre>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function PublishCard({ data, busy, run }: { data: AdminQueueResponse; busy: boolean; run: Run }) {
  const requests = data.publishRequests.filter((r) => r.status === "pending");
  const approved = data.staging.filter((s) => s.status === "approved").length;
  const [requestId, setRequestId] = useState("");
  const [version, setVersion] = useState("");
  const [notes, setNotes] = useState("");
  const valid = /^\d+\.\d+\.\d+$/.test(version.trim());

  const submit = async () => {
    const ok = await run(
      () => call(API.adminPublish, { version: version.trim(), releaseNotes: notes.trim(), ...(requestId ? { publishRequestId: requestId } : {}) }),
      `Pack ${version.trim()} is live.`,
    );
    if (ok) {
      setRequestId("");
      setVersion("");
      setNotes("");
    }
  };

  return (
    <section className="bento-card">
      <h2>Publish a pack</h2>
      <p>{approved === 0 ? "No newly approved problems are waiting." : `${approved} approved ${approved === 1 ? "problem" : "problems"} will be included.`}</p>
      <form className="aq-form" onSubmit={(e: FormEvent) => e.preventDefault()}>
        {requests.length > 0 && (
          <>
            <label htmlFor="aq-req">Agent request</label>
            <select
              id="aq-req"
              value={requestId}
              onChange={(e) => {
                const req = requests.find((r) => r.id === e.target.value);
                setRequestId(e.target.value);
                if (req) {
                  setVersion(req.version);
                  setNotes(req.releaseNotes);
                }
              }}
            >
              <option value="">None, publish manually</option>
              {requests.map((r) => <option key={r.id} value={r.id}>{r.version} from {r.requestedBy}</option>)}
            </select>
          </>
        )}
        <label htmlFor="aq-ver">Version</label>
        <input id="aq-ver" className="mono" placeholder="1.1.0" value={version} onChange={(e) => setVersion(e.target.value)} />
        <label htmlFor="aq-notes">Release notes</label>
        <textarea id="aq-notes" rows={4} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        <div>
          <Confirm label="Publish" question={`Send ${version.trim()} to every desktop app?`} disabled={busy || !valid} onYes={() => void submit()} />
        </div>
      </form>
    </section>
  );
}

function PinCard({ pin, busy, run }: { pin: PinStatus; busy: boolean; run: Run }) {
  const [value, setValue] = useState("");
  const valid = /^[0-9]{6,8}$/.test(value);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    const next = value;
    setValue("");
    await run(() => call(API.adminPinSet, { pin: next }), "PIN saved.");
  };
  return (
    <section className="bento-card ambient-violet">
      <h2>Agent PIN</h2>
      <p>
        {!pin.configured
          ? "No PIN is set, so agent publishes always wait for approval."
          : pin.enabled
            ? "Armed. An agent with the PIN can publish without approval."
            : "Disarmed. Agent publishes always wait for approval."}
        {pin.updatedAt ? ` Changed ${new Date(pin.updatedAt).toLocaleString()}.` : ""}
      </p>
      <form className="aq-form" onSubmit={(e) => void save(e)}>
        <label htmlFor="aq-pin">{pin.configured ? "New PIN" : "PIN"} (6–8 digits)</label>
        <div className="aq-row">
          <input id="aq-pin" type="password" inputMode="numeric" autoComplete="new-password" maxLength={8} value={value}
            onChange={(e) => setValue(e.target.value.replace(/\D/g, ""))} />
          <button type="submit" className="aq-btn primary" disabled={busy || !valid}>{pin.configured ? "Replace PIN" : "Set PIN"}</button>
        </div>
      </form>
      <div className="aq-row" style={{ marginTop: "var(--space-4)" }}>
        <button type="button" role="switch" aria-checked={pin.enabled} className="aq-btn" disabled={busy || !pin.configured}
          onClick={() => void run(() => call(pin.enabled ? API.adminPinDisarm : API.adminPinArm, {}), pin.enabled ? "PIN disarmed." : "PIN armed.")}>
          {pin.enabled ? "Disarm" : "Arm"}
        </button>
        <Confirm label="Reset lockouts" question="Clear all failed PIN attempts?" disabled={busy}
          onYes={() => void run(() => call(API.adminPinResetLockout, {}), "Lockouts cleared.")} />
      </div>
    </section>
  );
}

export default function AdminQueue() {
  const [data, setData] = useState<AdminQueueResponse | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setData(await call<AdminQueueResponse>(API.adminQueue));
  }, []);

  const run: Run = useCallback(
    async (work, done) => {
      setBusy(true);
      setNotice(null);
      let ok = false;
      try {
        await work();
        ok = true;
        setNotice({ ok: true, text: done });
        await load();
      } catch (e) {
        const text = e instanceof Error ? e.message : "Request failed";
        setNotice({ ok: false, text: ok ? `${done} The list didn’t refresh: ${text}` : text });
      } finally {
        setBusy(false);
      }
      return ok;
    },
    [load],
  );

  useEffect(() => {
    load().catch((e: unknown) => setNotice({ ok: false, text: e instanceof Error ? e.message : "The queue didn’t load" }));
  }, [load]);

  const pending = data?.staging.filter((s) => s.status === "pending_review").length ?? 0;
  let body: ReactNode = null;
  if (data) {
    // Named in the prompt and sent explicitly: the previous pack may itself be one that was withdrawn.
    const active = data.releases.find((r) => r.isActive);
    const previous = data.releases
      .filter((r) => active && r.version !== active.version && r.publishedAt <= active.publishedAt)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0];
    body = (
      <>
        <section className="bento-card aq-wide">
          <h2>Review queue</h2>
          {data.staging.length === 0 ? (
            <p>Nothing is staged. Problems appear here when an agent submits them over MCP.</p>
          ) : (
            <div className="aq-scroll">
              <table>
                <thead><tr><th scope="col">Problem</th><th scope="col">Elo</th><th scope="col">Tests</th><th scope="col">Submitted</th><th scope="col">Decision</th></tr></thead>
                <tbody>{data.staging.map((s) => <StagingRows key={s.id} item={s} busy={busy} run={run} />)}</tbody>
              </table>
            </div>
          )}
        </section>
        <PublishCard data={data} busy={busy} run={run} />
        <PinCard pin={data.pin} busy={busy} run={run} />
        <section className="bento-card aq-wide">
          <div className="aq-head">
            <h2>Releases</h2>
            <Confirm label="Rollback active pack" question={`Make pack ${previous?.version} active again?`} danger disabled={busy || !previous}
              onYes={() => void run(() => call(API.adminRollback, { version: previous!.version }), `Pack ${previous!.version} is active.`)} />
          </div>
          {data.releases.length === 0 ? (
            <p>No packs have been published.</p>
          ) : (
            <ul className="aq-list">
              {data.releases.map((r) => (
                <li key={r.version}>
                  <span>
                    <b className="mono">{r.version}</b> {r.isActive && <span className="pill text-cobalt">Active</span>}
                    <small className="text-muted" style={{ display: "block" }}>
                      {r.problemCount} problems · {new Date(r.publishedAt).toLocaleString()} · <span className="mono">{r.sha256.slice(0, 12)}</span>
                    </small>
                  </span>
                  {!r.isActive && (
                    <Confirm label="Make active" question={`Switch everyone to ${r.version}?`} disabled={busy}
                      onYes={() => void run(() => call(API.adminRollback, { version: r.version }), `Pack ${r.version} is active.`)} />
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </>
    );
  }

  return (
    <div className="aq">
      <style>{CSS}</style>
      <header className="aq-head aq-wide">
        <h1>Admin</h1>
        <div className="aq-row">
          {data && <span className="pill">{pending} waiting for review</span>}
          <button type="button" className="aq-btn" disabled={busy} onClick={() => void run(load, "Queue refreshed.")}>Refresh</button>
        </div>
      </header>
      <div className="aq-wide" aria-live="polite">
        {notice && <div className={`elevated aq-note ${notice.ok ? "text-pass" : "aq-fail"}`}>{notice.text}</div>}
        {!data && !notice && <section className="bento-card text-muted" aria-busy="true">Loading the queue…</section>}
      </div>
      {body}
    </div>
  );
}
