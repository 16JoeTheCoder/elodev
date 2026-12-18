import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";
import { check as checkUpdate } from "@tauri-apps/plugin-updater";
import { SkillTreeCanvas } from "@elodev/ui";
import {
  IPC_EVENTS,
  type AppUpdateInfo,
  type NextProblem,
  type PackSyncStatus,
  type SkillLaunchAction,
  type SkillNodeData,
  type UserRatingState,
} from "@elodev/contracts";
import { invoke } from "./ipc";
import CodeWorkspace from "./features/editor/CodeWorkspace";
import PlacementBar from "./features/onboarding/PlacementBar";
import ProfileDrawer, { EloHeader } from "./features/profile/ProfileDrawer";

type View = "code" | "tree";

const CSS = `
.app { height: 100vh; display: grid; grid-template-rows: auto auto minmax(0, 1fr); overflow: hidden; background: var(--void); }
.app-top { display: flex; align-items: center; gap: var(--space-4); padding: 8px var(--space-4);
  border-bottom: 1px solid var(--hairline); background: rgba(12,12,18,0.85); }
.app-brand { display: flex; align-items: center; gap: 8px; font-weight: 800; letter-spacing: -0.02em; }
.app-brand i { width: 18px; height: 18px; border-radius: 5px; background: linear-gradient(135deg, var(--cobalt), var(--violet));
  box-shadow: 0 0 14px var(--cobalt-glow); display: inline-block; }
.app-tabs { display: flex; gap: 2px; padding: 2px; border-radius: var(--radius-pill); background: var(--elevated);
  border: 1px solid var(--hairline); }
.app-tabs button, .app-ghost { appearance: none; border: 0; background: transparent; color: var(--text-muted); font: inherit;
  font-weight: 500; padding: 4px 14px; border-radius: var(--radius-pill); cursor: pointer; }
.app-tabs button[aria-pressed="true"] { color: var(--text); background: var(--card); box-shadow: inset 0 0 0 1px var(--hairline-strong); }
.app-ghost:hover { color: var(--text); }
.app-spacer { flex: 1; }
.app-strip { display: flex; align-items: center; gap: var(--space-3); padding: 6px var(--space-4); font-size: 12px;
  border-bottom: 1px solid var(--hairline); color: var(--text-muted); background: var(--card); }
.app-strip button { appearance: none; border: 1px solid var(--hairline); background: var(--elevated); color: var(--text);
  font: inherit; padding: 2px 10px; border-radius: var(--radius-pill); cursor: pointer; }
.app-body { min-height: 0; position: relative; }
.app-pane { height: 100%; }
.app-pane[hidden] { display: none; }
.app-center { height: 100%; display: grid; place-items: center; color: var(--text-muted); }
.app-err { color: var(--warn); align-content: center; gap: var(--space-3); }
.app-err button { appearance: none; border: 1px solid var(--hairline); background: var(--elevated); color: var(--text);
  font: inherit; padding: 4px 14px; border-radius: var(--radius-pill); cursor: pointer; }
`;

async function installUpdate(): Promise<void> {
  const update = await checkUpdate();
  if (!update) throw new Error("no update");
  await update.downloadAndInstall();
  await relaunch();
}

export default function App() {
  const [rating, setRating] = useState<UserRatingState | null>(null);
  const [unsynced, setUnsynced] = useState(0);
  const [current, setCurrent] = useState<NextProblem | null>(null);
  const [tree, setTree] = useState<SkillNodeData[]>([]);
  const [view, setView] = useState<View>("code");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [strip, setStrip] = useState<{ text: string; action?: { label: string; run: () => void } } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshProfile = useCallback(async () => {
    const p = await invoke("cmd_get_profile", {});
    setRating(p.rating);
    setUnsynced(p.unsyncedSolves);
    setRefreshKey((k) => k + 1);
    return p;
  }, []);

  const refreshTree = useCallback(async () => {
    setTree(await invoke("cmd_get_skill_tree", {}));
  }, []);

  const loadNext = useCallback(async (skillId: string | null, skipAttempt: boolean) => {
    const next = await invoke("cmd_next_problem", { skillId, skipAttempt });
    setCurrent(next);
    setView("code");
  }, []);

  /** Loads a problem; a failure leaves the current one on screen and offers a retry. */
  const tryLoadNext = useCallback(
    (skillId: string | null, skipAttempt: boolean) => {
      const attempt = () => {
        loadNext(skillId, skipAttempt).catch((e) =>
          setStrip({
            text: `Couldn't load a problem: ${String(e)}`,
            action: {
              label: "Retry",
              run: () => {
                setStrip(null);
                attempt();
              },
            },
          }),
        );
      };
      attempt();
    },
    [loadNext],
  );

  const boot = useCallback(async () => {
    setError(null);
    try {
      await refreshProfile();
      await refreshTree();
      await loadNext(null, false);
    } catch (e) {
      setError(String(e));
    }
  }, [refreshProfile, refreshTree, loadNext]);

  useEffect(() => {
    let disposed = false;
    const unlisten: Array<() => void> = [];
    (async () => {
      unlisten.push(
        // Also sent when a background sync uploads solves, which changes the "ready to claim" count.
        await listen<{ stage: string }>(IPC_EVENTS.claimProgress, (ev) => {
          if (ev.payload.stage === "done") void refreshProfile();
        }),
        await listen<PackSyncStatus>(IPC_EVENTS.packsUpdated, (ev) => {
          setStrip({ text: `Problem pack ${ev.payload.activeVersion} loaded · ${ev.payload.problemCount} problems` });
          void refreshTree();
        }),
        await listen<AppUpdateInfo>(IPC_EVENTS.appUpdate, (ev) => {
          const info = ev.payload;
          setStrip({
            text:
              info.kind === "manual-deb"
                ? `Elodev ${info.version} is available — install the new .deb`
                : `Elodev ${info.version} is available`,
            action:
              info.kind === "manual-deb"
                ? { label: "Open release", run: () => void openUrl(info.url) }
                : {
                    label: "Install and restart",
                    run: () => {
                      setStrip({ text: `Installing Elodev ${info.version}…` });
                      installUpdate().catch(() =>
                        setStrip({
                          text: "The update could not be installed.",
                          action: { label: "Open release", run: () => void openUrl(info.url) },
                        }),
                      );
                    },
                  },
          });
        }),
      );
      if (disposed) unlisten.forEach((u) => u());
      else await boot();
    })();
    return () => {
      disposed = true;
      unlisten.forEach((u) => u());
    };
  }, [boot, refreshProfile, refreshTree]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        setView((v) => (v === "code" ? "tree" : "code"));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onPlaced = useCallback(
    (r: UserRatingState) => {
      setRating(r);
      tryLoadNext(null, false);
      void refreshTree();
    },
    [tryLoadNext, refreshTree],
  );

  const onRatingChange = useCallback(
    (r: UserRatingState) => {
      setRating(r);
      void refreshProfile();
      void refreshTree();
    },
    [refreshProfile, refreshTree],
  );

  const onSelectSkill = useCallback(
    (skillId: string, action: SkillLaunchAction) => {
      tryLoadNext(skillId, action === "skip");
    },
    [tryLoadNext],
  );

  const onClaim = useCallback(async () => {
    setStrip({ text: "Finish sign-in in your browser to claim your offline solves…" });
    try {
      const res = await invoke("cmd_start_loopback_claim", {});
      const retrying = Math.max(0, (await refreshProfile()).unsyncedSolves - res.rejectedCount);
      setStrip({
        text: `Claimed as @${res.handle} · ${res.syncedCount} solves verified${res.rejectedCount ? ` · ${res.rejectedCount} rejected` : ""}${retrying ? ` · ${retrying} will retry` : ""}`,
        action: { label: "View profile", run: () => void openUrl(res.profileUrl) },
      });
    } catch (e) {
      setStrip({ text: `Claim failed: ${String(e)}` });
    }
  }, [refreshProfile]);

  return (
    <div className="app">
      <style>{CSS}</style>
      <header className="app-top">
        <span className="app-brand">
          <i aria-hidden="true" />
          Elodev
        </span>
        <div className="app-tabs" role="group" aria-label="View">
          <button aria-pressed={view === "code"} onClick={() => setView("code")}>
            Code
          </button>
          <button
            aria-pressed={view === "tree"}
            onClick={() => {
              setView("tree");
              void refreshTree();
            }}
            title="Ctrl+T"
          >
            Skill Tree
          </button>
        </div>
        <span className="app-spacer" />
        <EloHeader
          rating={rating}
          unsyncedSolves={unsynced}
          onOpenProfile={() => setDrawerOpen((o) => !o)}
          onClaim={() => void onClaim()}
        />
      </header>
      {rating && rating.placementElo === null ? (
        <PlacementBar onPlaced={onPlaced} />
      ) : strip ? (
        <div className="app-strip" role="status">
          <span>{strip.text}</span>
          {strip.action && <button onClick={strip.action.run}>{strip.action.label}</button>}
          <span className="app-spacer" />
          <button className="app-ghost" aria-label="Dismiss" onClick={() => setStrip(null)}>
            ✕
          </button>
        </div>
      ) : (
        <div />
      )}
      <div className="app-body">
        {error ? (
          <div className="app-center app-err" role="alert">
            {error}
            <button onClick={() => void boot()}>Retry</button>
          </div>
        ) : (
          <>
            {view === "tree" && (
              <SkillTreeCanvas nodes={tree} readOnly={false} onSelectSkill={onSelectSkill} height="100%" />
            )}
            {/* Stays mounted behind the tree: unmounting would throw away the code being written. */}
            <div className="app-pane" hidden={view !== "code"}>
              {current && rating ? (
                <CodeWorkspace
                  current={current}
                  rating={rating}
                  active={view === "code"}
                  onRatingChange={onRatingChange}
                  onProblemChange={setCurrent}
                />
              ) : (
                <div className="app-center">Warming up Python…</div>
              )}
            </div>
          </>
        )}
        <ProfileDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} refreshKey={refreshKey} />
      </div>
    </div>
  );
}
