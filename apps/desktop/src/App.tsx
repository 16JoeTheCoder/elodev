import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";
import { check as checkUpdate } from "@tauri-apps/plugin-updater";
import { SkillTreeCanvas } from "@elodev/ui";
import {
  DEFAULT_PREFERENCES,
  IPC_EVENTS,
  type AppUpdateInfo,
  type ClaimProgressEvent,
  type NextProblem,
  type PackSyncStatus,
  type SkillLaunchAction,
  type SkillNodeData,
  type UserPreferences,
  type UserRatingState,
} from "@elodev/contracts";
import { invoke } from "./ipc";
import CodeWorkspace from "./features/editor/CodeWorkspace";
import PlacementBar from "./features/onboarding/PlacementBar";
import HomeScreen from "./features/home/HomeScreen";
import ProfileDrawer, { EloHeader, type ClaimState } from "./features/profile/ProfileDrawer";

type View = "home" | "code" | "tree";
type Strip = { text: string; brief?: boolean; action?: { label: string; run: () => void } };

/** Read by public/theme.js before the first paint; SQLite holds the real preference. */
const THEME_KEY = "elodev.theme";
/** Where the ghost-text switch lived before 0.42.0. */
const OLD_FIM_KEY = "elodev.editor.fimGhostText";

/** Returns the old ghost-text choice once, then forgets it. */
function takeOldFimChoice(): boolean | null {
  try {
    const old = localStorage.getItem(OLD_FIM_KEY);
    localStorage.removeItem(OLD_FIM_KEY);
    return old === null ? null : old === "1";
  } catch {
    return null;
  }
}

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
  const [strip, setStrip] = useState<Strip | null>(null);
  const [claim, setClaim] = useState<ClaimState>({ phase: "idle" });
  const claimingRef = useRef(false);
  /** Extra text of the last "done" event, e.g. that the session will not survive a restart. */
  const claimNoteRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  // Null until loaded: the editor starts with the stored font, theme and layout.
  const [prefs, setPrefs] = useState<UserPreferences | null>(null);
  const prefsRef = useRef<UserPreferences>(DEFAULT_PREFERENCES);
  const prefsSaveRef = useRef<Promise<unknown>>(Promise.resolve());

  // Good news does not need to be dismissed by hand.
  useEffect(() => {
    if (!strip?.brief) return;
    const t = window.setTimeout(() => setStrip(null), 4000);
    return () => window.clearTimeout(t);
  }, [strip]);

  const notice = useCallback((text: string) => setStrip({ text }), []);
  const open = useCallback(
    (url: string) => {
      openUrl(url).catch((e) => notice(`Couldn't open your browser: ${String(e)}`));
    },
    [notice],
  );

  const changePrefs = useCallback(
    (patch: Partial<UserPreferences>) => {
      const next = { ...prefsRef.current, ...patch };
      prefsRef.current = next;
      setPrefs(next);
      // One after the other, so the last change is also the one that is stored.
      prefsSaveRef.current = prefsSaveRef.current
        .then(() => invoke("cmd_set_preferences", { prefs: next }))
        .catch((e) => notice(`Couldn't save your preferences: ${String(e)}`));
    },
    [notice],
  );

  const theme = prefs?.theme;
  useEffect(() => {
    if (!theme) return;
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Only the first frame of the next launch depends on this.
    }
    getCurrentWindow()
      .setTheme(theme)
      .catch((e) => console.warn("could not set the window theme", e));
  }, [theme]);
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
    const seq = ++loadSeqRef.current;
    const next = await invoke("cmd_next_problem", { skillId, skipAttempt });
    if (seq !== loadSeqRef.current) return; // a later pick wins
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
      let stored = await invoke("cmd_get_preferences", {});
      const oldFim = takeOldFimChoice();
      if (oldFim !== null) stored = await invoke("cmd_set_preferences", { prefs: { ...stored, fimGhostText: oldFim } });
      prefsRef.current = stored;
      setPrefs(stored);
      if (stored.launchToEditor) await loadNext(null, false);
      else setView("home");
    } catch (e) {
      setError(String(e));
    }
  }, [refreshProfile, refreshTree, loadNext]);

  const showUpdate = useCallback(
    (info: AppUpdateInfo) => {
      const openRelease = { label: "Open release", run: () => open(info.url) };
      if (info.kind === "manual-deb") {
        setStrip({ text: `Elodev ${info.version} is available — install the new .deb`, action: openRelease });
        return;
      }
      setStrip({
        text: `Elodev ${info.version} is available`,
        action: {
          label: "Install and restart",
          run: () => {
            setStrip({ text: `Installing Elodev ${info.version}…` });
            installUpdate().catch(() => setStrip({ text: "The update could not be installed.", action: openRelease }));
          },
        },
      });
    },
    [open],
  );

  const onCheckUpdate = useCallback(async () => {
    notice("Checking for updates…");
    try {
      const info = await invoke("cmd_check_update", {});
      if (info) showUpdate(info);
      else setStrip({ text: "Elodev is up to date.", brief: true });
    } catch (e) {
      notice(`Couldn't check for updates: ${String(e)}`);
    }
  }, [notice, showUpdate]);

  useEffect(() => {
    let disposed = false;
    const unlisten: Array<() => void> = [];
    (async () => {
      unlisten.push(
        // Also sent when a background sync uploads solves, which changes the "ready to claim" count.
        await listen<ClaimProgressEvent>(IPC_EVENTS.claimProgress, (ev) => {
          const { stage, message } = ev.payload;
          if (stage === "done") {
            claimNoteRef.current = message;
            void refreshProfile();
          } else if (claimingRef.current && stage !== "error") {
            setClaim({ phase: "running", stage, message });
          }
        }),
        await listen<PackSyncStatus>(IPC_EVENTS.packsUpdated, (ev) => {
          setStrip({ text: `Problem pack ${ev.payload.activeVersion} loaded · ${ev.payload.problemCount} problems` });
          void refreshTree();
        }),
        await listen<AppUpdateInfo>(IPC_EVENTS.appUpdate, (ev) => showUpdate(ev.payload)),
      );
      if (disposed) unlisten.forEach((u) => u());
      else await boot();
    })();
    return () => {
      disposed = true;
      unlisten.forEach((u) => u());
    };
  }, [boot, refreshProfile, refreshTree, showUpdate]);

  /** The first visit to the editor picks a problem, unless one was already loaded. */
  const showCode = useCallback(() => {
    if (current) setView("code");
    else tryLoadNext(null, false);
  }, [current, tryLoadNext]);

  const showTree = useCallback(() => {
    setView("tree");
    void refreshTree();
  }, [refreshTree]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== "t") return;
      // Not while something is on top of the view that would be switched.
      if (e.defaultPrevented || e.repeat || drawerOpen || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      if (view === "tree") showCode();
      else showTree();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, view, showCode, showTree]);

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
    if (claimingRef.current) return;
    claimingRef.current = true;
    claimNoteRef.current = null;
    setClaim({ phase: "running", stage: "waiting_browser", message: null });
    notice("Finish sign-in in your browser to claim your offline solves…");
    try {
      const res = await invoke("cmd_start_loopback_claim", {});
      setClaim({ phase: "done", result: res });
      const retrying = Math.max(0, (await refreshProfile()).unsyncedSolves - res.rejectedCount);
      setStrip({
        text: `Claimed as @${res.handle} · ${res.syncedCount} solves verified${res.rejectedCount ? ` · ${res.rejectedCount} rejected` : ""}${retrying ? ` · ${retrying} will retry` : ""}${claimNoteRef.current ? ` · ${claimNoteRef.current}` : ""}`,
        action: { label: "View profile", run: () => open(res.profileUrl) },
      });
    } catch (e) {
      setClaim((c) => (c.phase === "done" ? c : { phase: "error", message: String(e) }));
      notice(`Claim failed: ${String(e)}`);
    } finally {
      claimingRef.current = false;
    }
  }, [notice, open, refreshProfile]);

  return (
    <div className="app">
      <header className="app-top">
        <button type="button" className="app-brand" onClick={() => setView("home")} title="Home">
          Elodev
        </button>
        <nav className="app-nav" aria-label="Views">
          <button
            type="button"
            className={`app-link${view === "home" ? " app-link--active" : ""}`}
            aria-current={view === "home" ? "page" : undefined}
            onClick={() => setView("home")}
          >
            Home
          </button>
          <button
            type="button"
            className={`app-link${view === "tree" ? " app-link--active" : ""}`}
            aria-current={view === "tree" ? "page" : undefined}
            onClick={view === "tree" ? showCode : showTree}
            title="Ctrl+T"
          >
            {view === "tree" ? "Back to code" : "Skill tree"}
          </button>
        </nav>
        <span className="app-spacer" />
        <EloHeader
          rating={rating}
          unsyncedSolves={unsynced}
          onOpenProfile={() => setDrawerOpen((o) => !o)}
        />
      </header>
      <div>
        {rating && rating.placementElo === null && <PlacementBar onPlaced={onPlaced} />}
        {strip && (
          <div className="app-strip" role="status">
            <span>{strip.text}</span>
            {strip.action && <button onClick={strip.action.run}>{strip.action.label}</button>}
            <span className="app-spacer" />
            <button className="app-ghost" aria-label="Dismiss" onClick={() => setStrip(null)}>
              ✕
            </button>
          </div>
        )}
      </div>
      <div className="app-body">
        {error ? (
          <div className="app-center app-err" role="alert">
            {error}
            <button onClick={() => void boot()}>Retry</button>
          </div>
        ) : (
          <>
            {view === "tree" && (
              <SkillTreeCanvas nodes={tree} readOnly={false} onSelectSkill={onSelectSkill} height="100%" themeMode={theme} />
            )}
            {view === "home" && prefs && (
              <HomeScreen
                lastProblemTitle={current?.problem.title ?? null}
                rating={rating}
                launchToEditor={prefs.launchToEditor}
                onResume={showCode}
                onAdaptiveGrind={() => tryLoadNext(null, false)}
                onOpenTree={showTree}
                onToggleLaunchToEditor={(launchToEditor) => changePrefs({ launchToEditor })}
              />
            )}
            {/* Stays mounted behind the tree: unmounting would throw away the code being written. */}
            <div className="app-pane" hidden={view !== "code"}>
              {current && rating && prefs ? (
                <CodeWorkspace
                  current={current}
                  active={view === "code"}
                  onRatingChange={onRatingChange}
                  onProblemChange={setCurrent}
                  prefs={prefs}
                  onPrefsChange={changePrefs}
                  onNotice={notice}
                />
              ) : (
                <div className="app-center">Warming up Python…</div>
              )}
            </div>
          </>
        )}
        <ProfileDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          refreshKey={refreshKey}
          claim={claim}
          onClaim={() => void onClaim()}
          onCheckUpdate={() => void onCheckUpdate()}
        />
      </div>
    </div>
  );
}
