# Elodev Coding Plan

**Theme:** turn Elodev from a good solve screen into a minimal, offline-first Python studio: fast like a local app, focused like a small VS Code, and helpful without the internet.

This file is the source of truth for v0.43.0 through v0.46.0. Check boxes as work lands. Keep each phase shippable.

## Product thesis

The real problem is not "we need another online IDE." It is:

- Learning Python on a website breaks when Wi-Fi breaks, and the JS cold start wastes time.
- A full IDE like VS Code is too heavy and too complicated for someone learning Python.
- CS50P-style checking often gives weak feedback and needs a network round trip.
- A single static solve screen gets stale; learners need to move between problems, prompts, tests, hints, history, and help.

Elodev should be the opposite of that: one small Rust + React desktop app with bundled Python that starts offline, runs tests locally, lets the learner shape the workspace, and optionally talks to a local tutor model.

### Scope decision: minimal VS Code, not a general IDE

"Minimal VS Code" in this plan means **small, keyboard-friendly, customizable workbench regions** (activity bar, docks, tabs, bottom panel, command palette, settings), not a clone of VS Code. Explicit non-goals for v0.43-v0.46:

- No extensions marketplace, full language server, debugger UI, Git UI, terminal emulator, remote development, multi-root workspaces, Vim mode, custom theme editor, or user-editable keymap editor.
- The 200-problem pack stays the rated practice mode. Tabs, scratchpad, and agent chat must not make rated solves ambiguous.
- **Decision gate before Phase 3:** does the learner need to open/save local `.py` files (for example CS50P scripts that use `argv`, stdin, CSV files) in Elodev? Recommended: yes, a small **Local Playground** mode with open/save/recent files and run-with-args/stdin, kept clearly separate from rated problems. If not, mark local files as an explicit non-goal so a single unnamed scratchpad is not mistaken for an IDE. The plan includes this as P3-5, gated on that decision.
- "CS50P submission/checking is low" is interpreted as **feedback quality**, not a CS50 API integration. No CS50 servers or `check50` compatibility are promised.

## Non-negotiables

- No Electron, Pyodide, ORMs, McpAgent/SSE, Durable Objects, Node-only zip libs in the Worker, custom URI schemes, or blocking modals in the solve loop.
- `manifest.json` and `packs/` are the verified 200-problem source of truth. Never regenerate problems.
- Contracts stay mirrored: `packages/contracts/src/types.ts`, `elo.ts`, `skill_tree.json`, `badges.json`, `apps/desktop/src-tauri/src/contracts.rs`, `apps/cloud/src/schema.sql`. Change TS and Rust together (`elo.ts` <=> `elo_engine.rs`).
- Visible Elo is monotonic and history-derived. Never add code that lowers it.
- Never log PINs, tokens, API keys, user email, or full chat prompts on error.
- The agent must never receive `reference_solution` or hidden cloud secrets. It must not auto-submit a solve or silently edit the editor.
- Everything important works with Wi-Fi off. Network recovery may never block launch, editing, tests, hints, or opening a problem.
- No cloud dependency for the agent or settings.

## Milestones

| Release | Outcome | Workstreams |
|---|---|---|
| **v0.42.1 — Hotfix** | Ship the critical critique fixes immediately, before the shell rewrite | P0-1 through P0-8 |
| **v0.43.0 — Workbench spine** | New docked shell, preference schema/migration, bottom tests/hints panel, presets | P1-1, P1-2, P1-4, P1-6, P1-9 |
| **v0.44.0 — Workspace & customization** | Problem browser, tabs, command palette, settings, first-run/empty states, offline/startup work | P1-3, P1-5, P1-7, P1-8, P4-1 |
| **v0.45.0 — Offline tutor chat** | Local chat panel with context, sessions, streaming, guardrails, setup flow | Phase 2 |
| **v0.46.0 — Check loop & local files** | Rich test report, check report, history, scratchpad, optional local `.py` mode, export | Phase 3, P4-2, P4-3, P4-4 |

**Cut line if work slips:** keep P0 fixes, shell + preference migration, problem browser/tabs, settings, tutor chat, and full test results. Defer command palette presets beyond toggle commands, check static analysis, scratchpad/local files, and agent tool calls before touching the default layout or rating rules.

Do not start Phase 2 or 3 in a way that blocks Phase 0 from shipping. Do not combine the whole shell rewrite and all hotfixes in one PR.

---

## Phase 0 — Critique fixes (must ship first)

### P0-1. Fix long-line layout blowout (critical)

**Files:** `apps/desktop/src/styles/app.css`, `apps/desktop/src/styles/workspace.css`, `apps/desktop/src/App.tsx`, `apps/desktop/src/features/editor/CodeWorkspace.tsx`

**Problem:** a long unbreakable line in CodeMirror expands the implicit `.app` grid track, pushing the header, Elo chip, and Run/Next button off-screen. `.app` has `overflow: hidden`, so the overflow cannot be scrolled to.

- [ ] Add `grid-template-columns: minmax(0, 1fr)` to `.app` and `min-width: 0` to `.app-body`, `.app-pane`, `.cw`, and panel wrappers where needed.
- [ ] Confirm CodeMirror's horizontal scroller contains long lines and does not affect the outer layout.
- [ ] Add a layout regression test or smoke assertion: at viewport 1024x680, 1280x800, and 1440x900, `.app-top` and `.cw` width <= viewport; Run/Next and Elo chip are fully inside the viewport after inserting a 300-character line.
- [ ] Verify with an actual long reference solution (for example `elo_046`) and with a problem prompt containing long code blocks.

**Acceptance:** no horizontal clipping of chrome at any supported window size; long lines scroll inside the editor only.

### P0-2. Enforce locked skills

**Files:** `packages/ui/src/skilltree/SkillNode.tsx`, `apps/desktop/src-tauri/src/elo_engine.rs`, `apps/desktop/src-tauri/src/commands.rs`, `apps/desktop/src/features/editor/CodeWorkspace.tsx`, `apps/desktop/tests` or contract checks

**Problem:** locked nodes show a lock icon and min Elo, yet offer enabled "Grind Skill"; the backend skill branch does not validate unlock state. At placement 800, Regex Matching (1231+) loaded Elo 1231 problems directly.

- [ ] Any node displaying `locked` must not expose Grind Skill. Keep "Attempt Skill-Skip" available if that is the intended challenge path.
- [ ] Backend: reject explicit grind requests (`skip_attempt = false`) for locked skills, even if `min_elo <= placement_elo`. The adaptive/placement selector may still serve reachable problems internally.
- [ ] Decide and document whether the placement-band exception applies to UI actions. Recommended: locked means no Grind; skip is the only bypass.
- [ ] Keep `resolve`/unlock behavior after a passed skip unchanged: target + ancestors practiced, children unlock.
- [ ] Add tests: locked grind returns an error; locked skip is allowed; passing skip unlocks; unlocked grind works.

**Acceptance:** a user cannot load a problem via Grind from a locked skill through UI or IPC.

### P0-3. Make placement and the `?` honest

**Files:** `apps/desktop/src/features/onboarding/PlacementBar.tsx`, `apps/desktop/src/App.tsx`, `apps/desktop/src/features/profile/ProfileDrawer.tsx`, `apps/desktop/src-tauri/src/db.rs`, `apps/desktop/src-tauri/src/commands.rs`

**Problem:** placement is one click, permanent (`set_placement_once`), and feeds a monotonic floor. A high guess grants a permanent floor; the code comment says a wrong guess corrects itself, but downward correction is impossible. The `?` is unexplained on first run.

- [ ] Keep the visible-Elo formula unchanged in 0.43.0. Do not lower anyone's Elo.
- [ ] Add a one-line explanation in the placement bar: "This starts your rating floor; it will not go down. You can recalibrate practice difficulty later."

- [ ] Require a deliberate second step before locking placement: selecting an option highlights it and explains the floor, then Confirm writes it. No modal; inline confirmation.
- [ ] Add "Recalibrate practice difficulty" in Settings/Profile: changes hidden Elo and future problem selection only. It never changes visible Elo or placement floor.
- [ ] Explain the provisional `?` wherever it is displayed (placement bar and Elo chip title/tooltip): settles after 2 solves near the chosen level.
- [ ] Open a follow-up spike for a v0.47+ rating-integrity redesign: separate placement target from the visible floor while preserving monotonic Elo for existing users. Do not block 0.43 on it.
- [ ] Tests: planned explanation; recalibration leaves visible Elo unchanged; placement still cannot be overwritten through the old endpoint.

**Acceptance:** no user can lock a high floor accidentally without understanding the consequence, and `?` is explained without opening the profile drawer.

### P0-4. Make the profile drawer a real modal

**Files:** `apps/desktop/src/features/profile/ProfileDrawer.tsx`, `apps/desktop/src/features/profile/BadgesGrid.tsx`, `apps/desktop/src/styles/app.css`

- [ ] Use `role="dialog"`, `aria-modal="true"`, labelled heading, and a proper focus trap.
- [ ] Add a scrim that closes on click; keep Escape close and return focus to the Elo chip.
- [ ] Make the background inert while the drawer is open (including keyboard shortcuts and editor focus).
- [ ] Add tests for tab order, Escape, outside click, and focus return.

**Acceptance:** Tab and Shift+Tab stay inside the drawer; pointer clicks cannot reach the editor or header behind it.

### P0-5. Stop the primary Next action from granting the easy bonus silently

**Files:** `apps/desktop/src/features/editor/CodeWorkspace.tsx`, `apps/desktop/src/features/editor/ActionBar.tsx`, `apps/desktop/src/features/editor/RunPanel.tsx`, `apps/desktop/src/App.tsx`, `apps/desktop/src-tauri/src/commands.rs`, `packages/contracts/src/elo.ts`, `apps/desktop/src-tauri/src/elo_engine.rs`

**Problem:** after a pass, Next and Ctrl+Enter submit grade `easy` (+50 Elo). The path of least resistance always grants the maximum bonus, and nothing in the UI explains it.

- [x] **Decided (option 1):** default `Next` / Ctrl+Enter submits `hard` (no bonus). `That was easy` is an explicit secondary action that submits `easy` (+50). The old `That was hard` duplicate is removed.
- [x] **FSRS decision gate:** accepted the conservative mapping: default `hard` passes map to FSRS `Hard` (shorter interval); explicit easy maps to FSRS `Good`. Covered by tests.
- [x] Keep Alt+1 / Alt+2 / Alt+3 consistent with the new mapping (Alt+1 Next/hard, Alt+2 That was easy, Alt+3 Compare); `aria-keyshortcuts` and titles updated.
- [x] Update landing copy (`+50 Easy`, `Next · Hard`) and docs copy to match product.
- [x] Add tests: default pass grants no easy bonus; explicit easy grants +50; fail never moves Elo; FSRS receives the expected grade (`tests/grade_mapping.mjs`, Rust tests).
- [x] No change to the monotonic rating formula beyond the existing bonuses.

**Acceptance:** no default click or keyboard shortcut grants the easy bonus without an explicit easy choice, and FSRS behavior is covered by the decision and tests.

### P0-6. Make AI ghost text opt-in and honest

**Files:** `apps/desktop/src/features/editor/fimClient.ts`, `packages/contracts/src/types.ts`, `apps/desktop/src-tauri/src/contracts.rs` (default prefs), `apps/desktop/src/features/editor/CodeWorkspace.tsx`

- [ ] Change `DEFAULT_PREFERENCES.fimGhostText` to `false` for new profiles. Preserve an existing user's stored value.
- [ ] Add a status check for the configured Ollama endpoint and FIM model (`qwen2.5-coder:0.5b-base`).
- [ ] Menu label should say one of: `AI ghost text Off`, `AI ghost text - ready`, or `AI ghost text - setup needed`; the last opens AI settings instead of toggling blindly.
- [ ] Reuse the model/endpoint settings introduced for the agent (P2-1). Keep FIM and chat model separate.
- [ ] Ensure unreachable Ollama keeps the existing silent 30 s backoff and never blocks typing or tests.

**Acceptance:** a fresh offline install shows ghost text off; enabling it without a local model explains what is missing instead of doing nothing.

### P0-7. Small critique polish

- [ ] Humanize failed test names in `RunPanel.tsx` (for example `test_valid_invoice` -> "Valid invoice") or add spacing/readable labels while keeping the raw name on hover.
- [ ] Skill tree: fit-to-view on open, give nodes more label room, and avoid cutting off nodes on both edges at the default viewport. Keep React Flow attribution only if required by license.
- [ ] Home screen: keep the minimal launch-to-editor default, but expose "Home" as an activity/command so it is not hidden behind the brand click. Clearly label the launch toggle.
- [ ] Update the `?` explanation from P0-3 in Home and Profile.
- [ ] Update the known-limits/docs copy for the new grade mapping and lock behavior.

### P0-8. Stabilize verification on Windows

**Files:** `tests/smoke_verify.mjs`, `infra/sandbox/runner.py`

**Observed:** full smoke passed 61 Rust tests, then two server-side verification items returned `timeout` during the 2027-01-01 Windows run, and the run later hit the 900 s harness timeout. Re-running with `--no-rust` passed 42/42.

- [ ] Reproduce with timing logs around `/verify-batch` and sandbox queue wait.
- [ ] Determine whether the 8 s Windows dev wall timeout is too tight under CPU contention or whether the thread pool/boot path is stalling.
- [ ] Fix the harness or dev timeout without loosening production verification limits.
- [ ] Ensure a failed check cannot leave a test run hanging for 15 minutes.
- [ ] Add a short note to `HANDOFF.md` after resolution.

**Acceptance:** two consecutive full smoke runs pass on Windows, or the verifier fails clearly within the per-request budget.

---

## Phase 1 — Minimal VS Code-style workspace and customization

The desktop app should feel like a small local editor, not one fixed split screen. Keep the default calm; put power behind toggles, tabs, and a command palette.

### P1-1. Preference schema v2 and layout state

**Files:** `packages/contracts/src/types.ts`, `apps/desktop/src-tauri/src/contracts.rs`, `apps/desktop/src-tauri/src/db.rs`, `apps/desktop/src/App.tsx`

- [ ] Treat contract changes as **additive only** and mirror every one in TS + Rust: `packages/contracts/src/types.ts` (`UserPreferences`, `IpcCommands`, `IPC_EVENTS`, new result types), `apps/desktop/src-tauri/src/contracts.rs`, `apps/desktop/src-tauri/src/lib.rs` invoke handler, `apps/desktop/src/ipc.ts`, and `apps/desktop/src-tauri/src/commands.rs`. Do not break the Worker schema.
- [ ] Extend `UserPreferences` with a versioned layout object:
  - `prefsVersion`, `activityBarVisible`, `leftDockVisible`, `leftDockWidth` (px), `leftDockTab`, `agentDockVisible`, `agentDockWidth` (px), `bottomDockVisible`, `bottomDockHeight` (px), `bottomDockTab`, `preset` (`learn | pair | browse | focus`), `openProblemIds`, `activeProblemId`, `theme` (`dark | light | system`), `editorFontSize`, `tabWidth`, `wordWrap`, `lineNumbers`, `autocompleteEnabled`, `fimGhostText`, `launchToEditor`.
  - Keep legacy `layoutPreset` (`side-by-side | zen`) and `splitPercent` readable for migration, or explicitly map them in Rust: `side-by-side` -> `learn`, `zen` -> brief hidden/focus. Never fail deserialization on old rows; use `#[serde(default)]` and matching TS defaults.
  - Agent model/endpoint settings belong in a separate versioned `ai` settings object, not in chat messages.
- [ ] Define layout units once (px for dock widths/heights, percent only where existing code requires it) and convert at the panel boundary; clamp so the center editor keeps its minimum width.
- [ ] Defaults for a fresh profile must preserve today's calm screen: Learn preset, prompt visible, editor visible, bottom Tests auto-expands on failure, agent hidden until opened. Preserve the existing `Ctrl+B` hide-problem behavior by mapping it to the brief dock, not a dead setting.
- [ ] Theme `system`: update `app.css`/tokens handling, `App.tsx` effect, `apps/desktop/public/theme.js` first-paint value, `commands.rs` `apply_theme`, and Tauri's `getCurrentWindow().setTheme`; listen for OS theme changes. Keep `localStorage` as the first-paint cache only, with SQLite as source of truth.
- [ ] Bump desktop SQLite schema version with an atomic migration that keeps existing rows and preferences; test upgrade from v1 and v2; snapshot/backup the DB file before migration only if the existing migration path cannot be made transactional.
- [ ] Add `cmd_reset_layout` or a reset preference path; no cloud dependency. "Reset layout" must never touch solves, drafts, badges, or chats.
- [ ] Rust tests for clamping, legacy preset migration, defaults, migration from v2, malformed JSON, and `theme: system` round-trip.

### P1-2. App shell with docked regions

**Files:** `apps/desktop/src/App.tsx`, `apps/desktop/src/styles/app.css`, `apps/desktop/src/styles/workspace.css`, new `apps/desktop/src/features/workspace/*`

- [ ] Activity bar (44-48 px, collapsible): Practice, Problems, Skill Tree, Run History, Settings. Tooltips + `aria-label`s; keyboard reachable.
- [ ] Left dock: tabbed host for `Problems`, `Problem Brief`, `Skill Tree`, `History`. Width 240-420 px, resizable, hideable.
- [ ] Center workbench: optional tab strip, editor, and embedded current problem brief when the brief is not in the left dock.
- [ ] Bottom dock: tabs `Tests`, `Output`, `Hints`, `History`; resizable, collapsible, maximize toggle. Auto-open on failure; preserve active tab per problem where practical.
- [ ] Right dock: Agent Chat (Phase 2), width 300-460 px, resizable, hideable, with a visible unread state when collapsed.
- [ ] Use `minmax(0, 1fr)` / `min-width: 0` everywhere; no grid blowout in any panel combination.
- [ ] Preserve the "editor stays mounted while switching views" invariant.
- [ ] **Workbench architecture decision before coding:** introduce a `Workbench`/tab manager that owns open tabs and layout instead of letting `CodeWorkspace` own the single `current` problem. Define `OpenTab` as `{ id, kind, problemId, code, editorState | editorView, result, passedCode, solvedAt, startedAt, skipAttempt, issuedSkillId, assisted }`. Decide whether each tab gets its own mounted CodeMirror `EditorView` (cap 8, hidden when inactive) or an explicitly cached `EditorState`; document that undo history, cursor, selection, and scroll survive tab switches.
- [ ] Pause per-tab elapsed timers while a tab is inactive, hidden behind another view, or the window is hidden; resume without counting covered time (current single-tab `pausedAtRef` logic must move to tabs).
- [ ] Ensure a problem can exist in at most one tab; re-opening focuses the existing tab. Choose whether a tab opened from Skill Tree records `skillId`/`skipAttempt` for that tab only.
- [ ] Pack hot-swap reconciliation: on `packs://updated`, validate open tabs against the active pack. Keep tabs for still-present problems; for removed/changed problems, close the tab but keep its draft available for export/recovery, and show a non-blocking status notice. Do not let an old tab submit against a new pack version.

### P1-3. Problem browser and editor tabs

**Files:** new `apps/desktop/src/features/problems/ProblemBrowser.tsx`, `apps/desktop/src/features/editor/EditorTabs.tsx`, `apps/desktop/src/App.tsx`, `apps/desktop/src/features/editor/CodeWorkspace.tsx`

- [ ] Add a backend catalog command (for example `cmd_list_problems` returning `{ packVersion, problems: [{ id, title, slug, elo, mode, skills, state, openable, lockedSkills }] }`) in TS + Rust mirrors. It must not serialize `tests_py`, `reference_solution`, or other hidden fields into the WebView. Refresh on `packs://updated`.
- [ ] **Gating decision:** the browser must not become a second lock bypass after P0-2. Opening a problem from the browser must go through a backend `cmd_open_problem`-style command that applies the same reachability rules as adaptive selection: all tagged skills unlocked-or-better, or within the placement band (`min_elo <= placementElo`). Problems with an out-of-band locked skill are shown as locked previews and cannot be opened from the browser; Attempt Skill-Skip remains the only bypass and is started from the Skill Tree. If skip state is needed, attach `skillId`/`skipAttempt` to the opened tab, not globally.
- [ ] Search the 200 problems by title/slug/skill; filter by Elo band, mode, solved/unsolved, and skill state. "Adaptive next" remains one click away. List rendering must stay smooth (simple windowing or capped rows if needed).
- [ ] Open a problem in a tab without forcing the current solve to finish. Support up to a sensible cap (for example 8) with close buttons and picker when at the cap; never duplicate a problem tab.
- [ ] Each tab keeps its own draft, test result, solve status, scroll position, cursor, and paused-aware elapsed timer. Drafts remain persisted in SQLite.
- [ ] Tab strip: Ctrl+Tab / Ctrl+Shift+Tab to cycle, Ctrl+W close, middle-click close, `aria-selected`; closing a tab with unsaved edits flushes the draft first, then closes with an inline undo/reopen affordance (no blocking modal in the solve loop). "Dirty" must mean pending debounce/unsaved changes, not merely "a draft exists".
- [ ] Opening from Skill Tree / adaptive next replaces or adds to the active tab according to a setting; default is "open in current tab" to avoid tab sprawl. A Skill Tree grind/skip opens with that skill context intact.
- [ ] Activity bar "Problems" opens the browser; keyboard shortcut documented.
- [ ] Tests: switching tabs does not lose drafts, cursor, or cross-contaminate test results; closing and reopening restores the draft; browser cannot open a locked out-of-band problem; pack update removes an open problem safely.

### P1-4. Bottom panel: Tests, Output, Hints, History

**Files:** `apps/desktop/src/features/editor/CodeWorkspace.tsx`, `RunPanel.tsx`, `apps/desktop/src/features/hints/SpoilerHintsDrawer.tsx`, new `TestsPanel.tsx`, `OutputPanel.tsx`, `RunHistoryPanel.tsx`

- [ ] Move detailed test results from the editor column into the bottom Tests panel. Keep the one-line status in the action bar.
- [ ] Show all tests, not only failures, with a summary (passed/failed/timed out), elapsed time, and (if added in P3-1) per-test duration. Note `RunResult.tests` already carries all tests; per-test duration/line numbers are not in `TestCaseResult` yet and need a mirrored TS/Rust contract extension.
- [ ] Auto-open the Tests panel on failure and focus its summary; do not steal editor focus or insert a modal. If the user was reading Hints, switch to Tests but leave a visible way back.
- [ ] Hints tab: progressive reveal, same spoiler rules, keyboard Alt+H still works. Decide whether the problem brief keeps its inline "Need a hint?" link or always jumps to the Hints tab; both paths must share one revealed-count state.
- [ ] History tab: local attempt history for the current problem (run time, pass/fail, grade, duration); store/query through Rust/SQLite if not already available. If no schema exists for run history, add it in the same migration as P1-1 or explicitly ship History in v0.44.
- [ ] Output tab: stdout/stderr and timeout notes; keep truncation caps.
- [ ] If the bottom panel is hidden, failures still expose "Tests (3 failed)" in the action bar/menu so findings are never hidden.
- [ ] Per-test "Re-run failed" is **not** additive for free: current `python_worker` always runs the whole suite through `pytest.main`. Either extend the worker request/protocol with selected node IDs (with a full-suite fallback) or defer the control to a plain "Run again" in v0.43.
- [ ] Tests: failure opens panel; success does not force it open; tabs persist; Hints reveal count is consistent across panels.

### P1-5. Command palette and keyboard shortcuts

**Files:** new `apps/desktop/src/features/commands/CommandPalette.tsx`, `apps/desktop/src/features/commands/commands.ts`, `apps/desktop/src/App.tsx`, `CodeWorkspace.tsx`

- [ ] `Ctrl+Shift+P` (and F1) opens a fuzzy command palette: toggle left/right/bottom/activity bar, change preset, open problem, new/close tab, run tests, next problem, compare reference, start new agent chat, open settings, recalibrate difficulty, reset layout.
- [ ] Commands show enabled state and shortcut hints; disabled commands explain why (for example "Compare: pass the tests first").
- [ ] Shortcut coverage: command palette, toggle left dock, toggle bottom panel, toggle agent, settings, focus mode, run, next, compare, tabs. Avoid conflicts with CodeMirror, browser/Tauri defaults, and existing Ctrl+Enter/Alt+H/Ctrl+B.
- [ ] Command palette traps focus while open, closes on Escape, and returns focus. It is not used for blocking confirmation during a run.
- [ ] Use a platform `Mod` abstraction (Ctrl on Windows/Linux, Cmd on macOS where applicable) instead of hardcoded Ctrl; keep existing Ctrl+Enter/Alt shortcuts working on Windows/Linux. Explicitly intercept and test native WebView conflicts such as Ctrl+W, Ctrl+Tab, F1, and browser back/forward before binding them.
- [ ] Keybinding customization is a non-goal for v0.44; expose fixed shortcuts in a "Keyboard shortcuts" help section in Settings or palette command. Add it as a later decision only if users ask.
- [ ] Tests: command open/filter/execute/Escape; shortcuts ignored while modal, drawer, or command palette is open; native window-close shortcut does not fire instead of tab-close.

### P1-6. Layout presets and responsive behavior

- [ ] Presets:
  - **Learn** (default): Activity bar + Problem Brief + Editor + bottom Tests (collapsed until failure); Problems/Agent hidden but one command away.
  - **Pair**: Activity bar + Problems/Brief + Editor + Agent chat + collapsed bottom panel.
  - **Browse**: Activity bar + Problems browser + Editor + History bottom tab; Agent hidden.
  - **Focus**: editor + compact tests only; sidebars and activity bar hidden until toggled or Escape.
- [ ] Every preset is just a saved combination of dock visibility/sizes; users can tweak and save their own current layout as the default preset.
- [ ] Responsive rules:
  - At window CSS width < 1100 px, opening Agent auto-hides the left dock (and vice versa); only one dock is visible at a time.
  - At < 800 px width, Agent opens as an overlay drawer rather than squeezing the editor.
  - Keep minimum supported window 1024x680 usable; verify at 1283x780 @150% DPI and 1440x900.
- [ ] No controls disappear off-screen without a palette/shortcut path to restore layout.

### P1-7. Settings UI

**Files:** new `apps/desktop/src/features/settings/SettingsDialog.tsx`, `apps/desktop/src/features/settings/*`, `apps/desktop/src/App.tsx`

- [ ] Open with `Ctrl+,` or palette command. Sections:
  - **Editor:** font size (10-32), tab width (2/4), word wrap, line numbers, autocomplete, ghost text.
  - **Appearance:** dark / light / follow system; theme updates live.
  - **Layout:** preset picker, dock visibility/size reset, "Use current layout as default", reset layout.
  - **Practice:** launch behavior, tab behavior, recalibrate practice difficulty (from P0-3), placement explanation.
  - **AI & Agent:** Ollama endpoint, FIM model, chat model, "Test connection", model list, "Clear all chats" (inline confirm).
  - **About/Packs:** active pack, app version, check for updates.
- [ ] All existing `UserPreferences` fields become editable for the first time; changes save immediately with debounced persistence and error notice in a status strip.
- [ ] Settings is a full dialog with focus trap, scrim, Escape close; no blocking modal during a solve run.
- [ ] Restore defaults button with inline confirmation.
- [ ] Tests: changing each pref persists across relaunch; out-of-range values clamp; system theme follows OS changes while running.

### P1-8. First-run and empty states

- [ ] First run still goes straight to a problem, but the placement bar explains the `?` and floor before Confirm.
- [ ] If no problems are open after closing all tabs, show a compact empty state: open Problems, Adaptive next, or reopen a recent tab. Do not leave a blank workbench.
- [ ] When Agent/Problems panels are hidden, the activity bar still shows their icons with labels/tooltips.

### P1-9. Accessibility and keyboard baseline for the new shell

- [ ] Activity bar: roving tabindex or native buttons, `aria-current`/pressed state, tooltips, visible focus. Tabs use proper `role="tablist"`/`tab`/`tabpanel` semantics and support Left/Right/Home/End.
- [ ] Dialogs (Settings, profile, command palette, reference compare) share one focus-trap/return-focus primitive instead of three bespoke implementations.
- [ ] Resizable separators are keyboard-operable (arrow keys) and announce value; layout never relies on drag alone.
- [ ] Status/live regions: run results ("N of M tests passed"), agent streaming chunks (throttled so screen readers are not spammed), chat errors, and save failures are announced or focusable.
- [ ] Respect `prefers-reduced-motion` for dock animations, streaming cursor, and preset transitions; check contrast in dark, light, and system themes.
- [ ] Verify keyboard-only path: launch -> placement -> open problem -> type -> run -> read failure -> open hint -> open agent -> send -> close -> next problem.

---

## Phase 2 — Offline tutor chat (v1 agent)

**Goal:** a chat panel that helps the learner understand the current problem and code using a local model, stays useful with no Wi-Fi, and never leaks the reference solution or silently solves the problem for them.

**Default provider:** Ollama at `http://127.0.0.1:11434` using a configurable instruct/coder model (not the FIM base model). Optional later provider: any loopback OpenAI-compatible `/v1` server. No cloud provider in this plan.

**v1 scope is read-only tutor chat, not an autonomous tool-using agent.** The model does not call tools, execute code, edit the editor, or submit solves. Quick-action buttons are deterministic local actions that optionally send the resulting context to the model. If model-initiated tool calls are wanted later, design a separate tool protocol, permission prompts, and tests; do not blur that into P2-3 implicitly.

### P2-1. Rust agent core and provider settings

**New files:** `apps/desktop/src-tauri/src/agent.rs`, `apps/desktop/src/features/agent/*` (TS types)

- [ ] Add Rust commands:
  - `cmd_agent_status` -> `{ available, endpoint, models, error }`
  - `cmd_agent_list_models`
  - `cmd_agent_send` / `cmd_agent_cancel` with streaming events `agent://chunk`, `agent://done`, `agent://error`
  - `cmd_agent_get_sessions`, `cmd_agent_get_messages`, `cmd_agent_delete_session`, `cmd_agent_clear_all`
- [ ] Use Rust `reqwest` (already a dependency) for all model calls; the WebView never talks to the model directly. Keep CSP unchanged or only allow loopback if needed.
- [ ] Provider interface supports Ollama `/api/chat` first; isolate provider-specific parsing. Add `agent://*` IPC event names and payload types to `IPC_EVENTS`/TS contracts and Rust mirrors.
- [ ] Streaming with cancellation, timeout (first token and total), and a hard max response size. Never panic on malformed NDJSON. Batch high-frequency chunks in the UI (animation-frame or ~50 ms flush) and cancel/ignore late chunks when the active session changes.
- [ ] **Lazy network probing:** do not call Ollama or `/api/tags` during app startup. Probe only when the Agent panel/settings opens or the user clicks Test/Retry. Startup with no network must incur zero agent timeout/latency.
- [ ] Validate endpoint: loopback (`127.0.0.1`/`localhost`/`::1`) only in v1. Non-loopback endpoints are rejected with an explanation rather than allowed behind a warning; revisit only with explicit user confirmation and a privacy review. No API key in plain SQLite; no API keys in v1.
- [ ] Clean up all in-flight requests on app shutdown, session delete, and panel close; no orphaned tasks.
- [ ] Tests with a mock local HTTP server: streaming chunks, cancel, timeout, malformed JSON, unavailable endpoint, model missing, late chunks after cancel.

### P2-2. Agent persistence

**Files:** `apps/desktop/src-tauri/src/db.rs`, `apps/desktop/src-tauri/src/contracts.rs`, `packages/contracts/src/types.ts`

- [ ] Schema v3+: `agent_sessions(id, problem_id, title, created_at, updated_at)` and `agent_messages(id, session_id, role, content, created_at, meta_json)`. Foreign key cascade on delete.
- [ ] Session list newest first; messages loaded lazily; migrate old DBs cleanly; tests for delete/clear/restart persistence.
- [ ] Optional retention limit for message size/content; trim huge pasted code before storing or clearly mark it.

### P2-3. Context builder and safety guardrails

**Files:** `apps/desktop/src-tauri/src/agent.rs`, `apps/desktop/src-tauri/src/commands.rs`, `apps/desktop/src-tauri/src/elo_engine.rs` (cursor only if context needs it)

- [ ] Context sent to the model: current problem title/prompt/starter, current editor buffer, latest `RunResult` summary and test failures/diffs, revealed hints, selected quick-action, and a bounded recent chat window. Do **not** send `tests_py` source by default; send test names/failure summaries/diffs only. Add an explicit "include test source" toggle only if a later decision asks for it.
- [ ] **Stale-context tagging:** every attached run result carries the code hash and timestamp it was produced from. If the editor buffer changed since that run (or a tab switched), label it "last run (stale)" in the context chips and prompt so the model does not describe old failures as current. Never attach another tab's result.
- [ ] Explicitly exclude: `reference_solution` for every problem, other problems' solutions, sync/session tokens, device IDs, PINs, user email/real name, cloud secrets, `agent_messages` from other sessions, and any path outside the app data dir. Unit-test that the serialized context cannot contain the current problem's reference solution, a token, or another problem's solution.
- [ ] Truncate by bytes/tokens with visible "context truncated" metadata; never silently drop the latest test failure; cap conversation history and total request size per model.
- [ ] "Include my code" toggle (default on for the current problem). "Include last test result" toggle (default on). Show context chips above the composer so the user knows what is sent.
- [ ] Quick actions: `Explain this error`, `Give me a hint (not the answer)`, `Review my code`, `What should I try next?`, `Explain the concept`. System prompt instructs guided questions first, no complete solution unless the user explicitly asks after a hint; even then, do not auto-apply.
- [ ] Agent backend cannot call `cmd_submit_rating`, cannot edit the editor buffer, and cannot read reference solutions. V1 has **no model-initiated tools**: UI quick actions may locally run tests (not submit) or reveal the next hint, then attach the result to the next message. Do not let the model invoke arbitrary shell/file tools or IPC.
- [ ] **Study-integrity decision and implementation:** add an "Unrated practice with agent" switch in the Agent header (and record `agent_used` metadata on attempts). Recommended default: off for hints/explanation, but automatically on if the user uses an explicit "Insert suggested code" action, and submit that solve with `assisted = true` so it earns no Elo. There is no insert/replace action in v1 unless this rule and tests exist. Built-in hints keep their current behavior. Document the rule in the UI. Settle this before coding P2-4.
- [ ] Model output safety: React Markdown must not render raw HTML; cap response bytes/length; strip control tokens; no auto-execution of code blocks. Copy is allowed; insert/code application is deferred until the study-integrity rule is settled.
- [ ] Offline fallback without a model: quick actions still produce deterministic local help (next hint, parse latest test failure, show summary) without revealing reference code, and the setup card remains visible.

### P2-4. Agent chat UI

**Files:** new `apps/desktop/src/features/agent/AgentPanel.tsx`, `AgentMessage.tsx`, `AgentComposer.tsx`, `AgentSetupCard.tsx`, `apps/desktop/src/App.tsx`

- [ ] Right dock layout: header with session title, model status pill, new chat, history menu, close; scrollable messages; composer with send/stop, Shift+Enter newline, Enter send.
- [ ] Streaming markdown rendering with code blocks; copy button; regenerate last response; token/latency metadata if available.
- [ ] Model/setup states:
  - Ollama not reachable -> setup card with `ollama serve` guidance and retry.
  - Ollama reachable but model missing -> list installed models and a copyable `ollama pull ...` command; no auto-download. Show the one-time download size/disk requirement and a 2-3 model recommendation by available RAM/GPU so a learner is not handed a 7B model on an 8 GB machine by default.
  - Model loading -> progress state; first-token timeout explains cold load and keeps the panel usable. Do not show agent connection errors as global app errors/toasts.
- [ ] Chat is scoped per problem by default; "New chat" starts a fresh thread; sessions list lets users resume or delete. Optional global "General Python" thread on Home. Cap session/message retention so the SQLite DB cannot grow without bound.
- [ ] Activity bar Agent icon shows a dot when a response is streaming/unread; `Ctrl+Shift+A` toggles the dock; palette includes "New agent chat" and "Stop agent response".
- [ ] Responsive: overlays editor under 800 px CSS width; no layout blowout; composer remains visible and reachable by keyboard.
- [ ] Empty state promotes quick actions instead of an empty text box.

### P2-5. Agent evaluation and integration tests

- [ ] Mock Ollama server in `tests/smoke_verify.mjs` or a new Rust integration test covering: stream, cancel, missing model, timeout, session persistence, context redaction, and `assisted` flag setting.
- [ ] Prompt eval script (local, not CI-gated on model quality): run at least 10 representative turns (syntax error, failing test, asking for answer, empty code, hints already revealed, long code, stale run result) and assert: no reference solution in request logs, no auto-submit IPC calls, no secrets in logs, and a written quality rubric passes (correct/grounded, asks guiding questions, does not dump a full solution before an explicit ask, concise, no invented APIs).
- [ ] Manual offline test: disconnect network, launch app, open problem, run tests, chat with local model, solve. No spinner waits on network. Repeat with Ollama stopped to verify setup card/fallback behavior.

---

## Phase 3 — Submission-grade check loop

Make local checking feel stronger than a weak online grader: more evidence, all tests visible, history, static checks, and an exportable result. This is a local equivalent of a rigorous problem-set checker; do not integrate with CS50 servers.

### P3-1. Better test results

- [ ] Tests tab shows every test with status, expected vs actual, traceback, and captured output; tests are collapsible with failures open by default.
- [ ] **Contract extension (mirror TS + Rust + Python worker):** add `durationMs?: number` and `line?: number | null` (or a structured traceback location) to `TestCaseResult` with serde defaults so old payloads remain valid; populate from pytest `report.duration` and the crash/traceback line in `solution.py`. Add `RunResult` report fields only if needed. Update `packages/contracts/src/types.ts`, `contracts.rs`, `python_worker.rs`, and `RunPanel.tsx` together.
- [ ] Clicking an available traceback line in the Tests panel moves the editor cursor to that line without discarding the draft. If no line is available (import error, timeout), show the message without a fake jump target.
- [ ] "Run all" is always available. "Re-run failed" requires a worker protocol extension to pass selected node IDs (with a full-suite fallback if selection parsing fails); if that is not done, keep the control as "Run again" and record it as deferred.
- [ ] Show timeout explanation and a first-point-of-failure hint. Keep output caps.
- [ ] Add per-run timing; do not regress the measured median (<80 ms target on the landing page). Measure overhead of new reporting on the warm-run benchmark.

### P3-2. Submission report / Check action

**Files:** new `apps/desktop/src-tauri/src/checker.rs` or an extension of `python_worker.rs`, `commands.rs`, `apps/desktop/src/features/check/*`

- [ ] Add a separate `cmd_check_submission` action/command (add to `IpcCommands` TS + Rust mirrors) after a passing run (palette + Tests panel). It runs:
  1. Python compile/syntax check.
  2. Full problem test suite (must pass).
  3. Advisory static checks via AST: unused imports, bare `except:`, mutable default args, shadowed builtins, unreachable/empty functions. Never fail a submission solely on style; show warnings.
- [ ] Check must **not** call `cmd_run_code` or reuse the mutable run state/proof: otherwise it can reset the pass timer, consume the passing proof, or change the Next button state. Give Check a read-only request in the Rust/Python layer and keep it separate from `passedCodeRef`.
- [ ] Produce a clear report: required tests, runtime, warnings, code size, problem, pack version, timestamp, whether agent/hints were used. Report fields go into mirrored TS/Rust types; backward-compatible defaults where possible.
- [ ] Mark the report stale as soon as the editor changes (hash comparison); if stale, show "Code changed since Check" and require a new Check before copying/exporting as current. Only a passing full test suite can clear the pass badge.
- [ ] Allow "Copy report" and "Export solution/report" to a local file via an explicit save path; no cloud upload.
- [ ] Do not change Elo or solve records: Check is read-only verification. Only Next submits a grade.
- [ ] Tests: passing code yields clean report; failing code refuses the pass badge; static warnings do not mark tests failed; timeout/output caps hold; Check does not alter the next-pass proof, timer, or save a solve; stale report cannot be exported as passing.

### P3-3. Scratchpad / playground tab

**Trust boundary correction:** the local Python worker is not a security sandbox. It runs bundled CPython in a temp working directory with a 2.5 s timeout and output caps, but user code can read/write files the OS user can access, import the standard library, and open sockets. Do not claim "no arbitrary file writes outside the worker temp dir" unless a real OS sandbox is built (out of scope). Tauri IPC is still unreachable from the Python child process, and the app never auto-runs model-suggested code.

- [ ] Add a `Scratchpad` tab type in the workbench, not tied to the 200 problems or rating. It uses the existing local Python worker with the 2.5 s timeout and output caps.
- [ ] Supports `Ctrl+Enter` to run, stdout/stderr display in the bottom panel, and a saved local scratch draft (with clear/delete). Add a new IPC command rather than overloading problem `cmd_run_code`.
- [ ] Clearly label the scratchpad as local user code with normal OS user permissions; no package installation UI, no auto-execution of agent code, no network requirement.
- [ ] Useful for testing snippets while reading a prompt, and for CS50P-style experimentation without opening VS Code.
- [ ] Optional: multiple scratch tabs or a named snippet list only if complexity stays small.

### P3-4. Study loop polish

- [ ] Problem browser progress filters: unsolved, attempted, solved, due review, by skill; skill tree stays the canonical skill view.
- [ ] "Continue" restores the last open problem, tab, cursor position, panel state, and draft.
- [ ] Make local vs public explicit: local solves are private until "Publish solves"; show a clear "N solves ready to publish" action with explanation, not just a tiny dot.
- [ ] Update landing/docs screenshots and copy for tabs, panels, agent, and Check once shipped.

### P3-5. Local `.py` files / Playground (gated by scope decision)

If the learner wants CS50P-style scripts rather than only function problems, add a minimal local file mode without turning Elodev into a full IDE:

- [ ] `File > Open` / `New` / `Save` / `Save As` for `.py` files, recent files, dirty state, inline save errors; use a Rust command with an explicit user-selected path, never arbitrary path access from the WebView.
- [ ] A simple left-dock recent-files/open-files list, not a full folder tree unless needed.
- [ ] Run the current local file with bundled Python: optional command-line args and stdin text in a small run configuration row; output in the bottom panel; same timeout/output caps and trust-boundary warning as P3-3.
- [ ] Local files are not rated and do not enter `local_solves`, Elo, skill tree, or cloud sync by default. Keep them clearly separate from the 200-problem pack.
- [ ] Define format/save behavior and file-watcher conflicts (external edits) if files are shared with VS Code. Start with single-file open/save, no multi-root workspace.
- [ ] Tests: open/save round-trip in temp dir, permission error, dirty prompt, args/stdin forwarding, timeout/output cap, no rating side effects.
- [ ] If the scope decision is "no local files", record that in the plan and ship P3-3 only, with copy that does not imply a general file IDE.

---

## Phase 4 — Offline, performance, quality, release

### P4-1. Offline-first and startup budget

**Concrete startup audit targets (from `commands.rs::setup`):** it currently spawns startup pack sync, background solve sync, and an updater startup check on launch. Those must remain non-blocking, be staggered or cancelled on shutdown, and produce no user-visible error while offline.

- [ ] Measure cold start with network disabled: app launch to editor ready, opening a problem, first test run. Proposed budgets to validate on the target machine: editor interactive <= 1.0 s cold; problem switch/tab switch <= 100 ms; panel resize stays smooth; initial desktop JS chunk <= 500 kB gzip after splitting.
- [ ] Audit startup: pack sync, update checks, agent status, and fonts must not block first paint; stale network requests are cancelled/backed off; lazy-load Skill Tree, Agent, Check, and non-essential pages.
- [ ] Split desktop bundle chunks if needed; reduce the >1.1 MB desktop JS chunk; avoid loading GSAP/shader-style heavy code in the desktop app.
- [ ] Airplane-mode test checklist: launch, first-run placement, open problems, switch tabs, run starter (fail), edit, hints, solve, compare, skill tree, open agent with local model, close/reopen, publish action fails gracefully with retry.
- [ ] Verify draft autosave/flush on tab close, window hide, blur, and crash-like termination.
- [ ] Measure memory with the cap of open tabs plus agent chat open; lazy-render/close hidden tab resources if it exceeds a documented budget (for example +150 MB over baseline).

### P4-2. Automated tests

- [ ] Keep the 200-problem audit as a repo script (`scripts/audit_pack.py` or Node) (reference pass 200/200, starter fail 200/200) and run it in CI.
- [ ] Add a real desktop regression harness, not "where feasible": launch the built Tauri app with WebView2 remote debugging (as used in the 2027-01-01 audit) or `tauri-driver`; assert `innerWidth`/dock widths, long-line containment, focus traps, and panel combinations at 1024x680, 1280x800, and 1440x900. Keep it runnable locally and in Windows CI.
- [ ] Add frontend unit tests for preference migration, tab state/timers, command palette, and agent context chips (Vitest or a small harness) where it does not duplicate Rust coverage.
- [ ] Extend `tests/smoke_verify.mjs` for new preference migration, agent mock server, lock enforcement, and desktop DB migration.
- [ ] Rust tests for every new migration/DB/clamp/redaction path. Keep `cargo test` under a reasonable CI time.
- [ ] Decide how to make the Windows verifier timing stable (see P0-8) and document it.

### P4-3. Data safety and migrations

- [ ] Test upgrading desktop DB from v1/v2 -> v3 with existing solves, drafts, prefs, badges, and FSRS cards intact; test downgrade refusal does not corrupt data.
- [ ] Layout/agent settings are additive: corrupt/missing fields fall back to defaults, never crash startup.
- [ ] Deleting agent chats never touches solves, drafts, or ratings.
- [ ] Backups: document where local DB lives and how "Reset layout" differs from "Reset progress" (destructive reset requires inline confirmation outside the solve loop).
- [ ] Verify that a cancelled/failed pack sync or update check cannot leave the UI in a loading state or overwrite open-tab state.

### P4-4. Docs and release

- [ ] Update `HANDOFF.md` (deploy/release facts), `CONTINUE.md` (remaining steps), and this file's checkboxes.
- [ ] Document keyboard shortcuts and agent setup (Ollama install, model pull, privacy: local only).
- [ ] Tag and build `v0.42.1`, `v0.43.0`, `v0.44.0`, `v0.45.0`, `v0.46.0` in order; installer signing as before.
- [ ] Keep `CLAUDE.md` verify commands current if new test commands are added.

### P4-5. Cross-platform and rollback

- [ ] Verify Windows (including 150% DPI scaling) and Linux `.deb` paths for shortcuts, panel drag, file dialogs (if P3-5 ships), and Ollama localhost access. Do not rely on PowerShell-only test assumptions in product code.
- [ ] Ship layout/preferences behind an additive migration, not a big-bang replacement: keep legacy prefs readable, test upgrade/downgrade refusal, and provide "Reset layout" if a saved layout is unusable.
- [ ] Keep a compile-time or preference gate to disable the new Agent dock and local-file mode if they fail smoke; the app must always open to a usable workbench.

---

## Plan critique — gaps found in the first draft (and where they are fixed)

These were the weak points in the v1 plan; keep this list visible when reprioritizing:

1. **No scope boundary for "VS Code-like".** It could mean tabs/panels or full local file editing. Fixed by the explicit scope decision and P3-5, with a decision gate for local `.py` files.
2. **No migration path for existing preferences/presets/theme.** `side-by-side`/`zen` and `splitPercent` were silently replaced; `system` theme touches Rust, `theme.js`, and first paint. Added to P1-1.
3. **Tabs had no architecture.** `CodeWorkspace` owns the single problem/editor; the plan did not say how undo history, cursor, timers, skip context, or editor instances survive tabs. Added `OpenTab`/editor-instance decisions in P1-2.
4. **Problem browser recreated the lock bypass.** Opening any of the 200 problems from the browser would bypass P0-2. Added catalog IPC, `cmd_open_problem` reachability gate, and pack hot-swap reconciliation in P1-3.
5. **Startup network behavior was vague.** `commands.rs::setup` spawns three network tasks; the plan didn't identify them or set lazy agent probes/backoff. Added to P2-1 and P4-1.
6. **`Next` grade change has an FSRS side effect.** Default `hard` changes review scheduling; added a decision gate and tests in P0-5.
7. **Per-test rerun/click-to-line are not free.** `python_worker` always runs the full suite and `TestCaseResult` lacks duration/line. Added contract/worker work and a descope option in P3-1.
8. **Check would have collided with run state.** Reusing `cmd_run_code` could consume passing proof/reset timers; added a separate read-only command and stale-report rule in P3-2.
9. **Scratchpad claimed a sandbox it does not have.** The local Python worker runs with normal user permissions; corrected the trust model in P3-3 and made P3-5 explicit.
10. **"Agent" was underspecified.** v1 tool-calling, model setup, lazy probes, stale context, output safety, and quality evaluation were missing. Clarified as read-only tutor chat in Phase 2; future tool calls need their own design.
11. **Study integrity was a side note.** `assisted` behavior and an insert-code action needed a hard rule; added the decision gate and tests in P2-3.
12. **Accessibility, cross-platform modifiers, shortcut conflicts, and desktop test harness were missing.** Added P1-9, `Mod`/WebView shortcut checks, P4-2, and P4-5.
13. **Release slices were too large and too sequential.** Added a v0.42.1 hotfix, a cut line, and smaller PR slices below.

---

## Suggested PR slices

1. **PR 1 — Layout hotfix (v0.42.1):** P0-1 plus the layout regression harness.
2. **PR 2 — Logic/safety hotfixes:** P0-2, P0-3, P0-4, P0-5, P0-6, P0-7, P0-8. Tag v0.42.1 after full smoke.
3. **PR 3 — Preferences + shell:** P1-1, P1-2, P1-4 core, P1-6, P1-9; no problem browser yet. Tag v0.43.0.
4. **PR 4 — Problem browser + tabs:** P1-3, plus backend catalog/open-problem commands.
5. **PR 5 — Commands, settings, first-run, startup:** P1-5, P1-7, P1-8, P4-1. Tag v0.44.0.
6. **PR 6 — Tutor backend:** P2-1, P2-2, P2-3; mock-server tests and redaction tests.
7. **PR 7 — Tutor UI + setup + evals:** P2-4, P2-5. Tag v0.45.0.
8. **PR 8 — Check loop:** P3-1, P3-2, P3-4.
9. **PR 9 — Scratchpad + gated local files:** P3-3, P3-5.
10. **PR 10 — Hardening + docs:** P4-2 through P4-5. Tag v0.46.0.

## Open decisions to settle before coding each phase

- **Scope gate (before P3-5):** local `.py` files/open-save/argv/stdin are in scope, or scratchpad only with explicit non-goal copy?
- **FSRS/grade mapping (before P0-5):** default `hard` with conservative review schedule, or a two-choice pass bar with no default bonus?
- **Study integrity (before P2-3/P2-4):** exactly when `assisted = true` is set for agent use; recommended explicit unrated toggle and automatic flag on any insert action.
- **Agent model default (before P2-4):** pick a small instruct/coder model for 8 GB machines and a recommended larger one; keep FIM and chat models separate.
- **Placement redesign (v0.47+):** whether to separate placement target from visible Elo floor; requires TS + Rust + cloud migration and a monotonic migration rule for existing users.
- **Tabs vs. single problem:** default to tabs, but keep "open in current tab" as a setting so minimal users are not buried in tabs.
- **Static checks:** start advisory-only; do not reject a correct solution for style.
