# Unified Super Pass — Elodev "Studio" (v0.43.0)

**Status:** single source of truth for the next coding pass. Supersedes the earlier v0.43.0-only `NEXT_PASS.md` draft and the phased PR slices in `PLAN.md`. Base: `main` at `c3e3010` (v0.42.1 code complete; tag/push/release artifacts are pre-flight).

**What v0.43.0 is:** the one combined "Studio" release that folds the old v0.43–v0.46 work into a single implementation pass — workbench, themes/glass, learner feedback, browser/tabs, settings/startup, tutor, and the Check loop. Internal milestones exist only to keep integration safe; there are no separate feature-pass handoffs.

## Non-negotiables

- Do not touch/regenerate `manifest.json` or `packs/`. Pack JSON is snake_case on disk, camelCase on the wire.
- Mirror every contract change in TS + Rust: `packages/contracts/src/types.ts`, `apps/desktop/src-tauri/src/contracts.rs`, `apps/desktop/src-tauri/src/lib.rs`, `apps/desktop/src/ipc.ts`, `apps/desktop/src-tauri/src/commands.rs`. Don't break the cloud Worker schema.
- Visible Elo stays monotonic and history-derived. Never add code that lowers it. P0-5 option 1 is settled: default Next/Ctrl+Enter = `hard` (no bonus); explicit "That was easy" = `easy` (+50).
- Agent v1 is **read-only tutor chat**: no model-initiated tools, no editor edits, no auto-submit. Never send `reference_solution`, `tests_py` source, PINs, tokens, API keys, or other sessions' chats. Never log secrets.
- No cloud dependency for layout, themes, settings, or agent. Network work (pack sync, solve sync, update check, Ollama probe) must never block startup, editing, tests, hints, or opening a problem.
- No blocking modals in the solve loop. No Electron/Pyodide/ORMs/McpAgent/SSE/Durable Objects/custom URI schemes. No pack regeneration.
- Local Python worker is **not** a security sandbox: bundled CPython runs with the user's OS permissions in a temp dir, 2.5 s timeout and output caps. Scratchpad/local files must say so and never auto-run agent-suggested code.
- Docker is absent here: don't claim `infra/sandbox/test_isolation.sh` ran.

## Feature set (definition of done)

### 1. Workbench, customization, and accessibility

- `UserPreferences` v2 with a versioned layout object: activity bar/dock visibility and sizes, left/right/bottom tabs, preset (`learn | pair | browse | focus`), open tabs/active problem, launch behavior (`launchToEditor`, `openInCurrentTab`), editor prefs (font 12–22 px, tab width, wrap, line numbers, autocomplete, ghost text), appearance fields, and a separate versioned `ai` settings object.
- Legacy `layoutPreset` / `splitPercent` remain readable and migrate (`side-by-side -> learn`, `zen -> focus`). Clamp sizes in Rust on read/write. Malformed/unknown fields fall back safely, never crash startup.
- Atomic SQLite migration preserving solves, drafts, badges, FSRS cards, prefs; tests upgrade from v1/v2. Back up the DB file before migrating; a DB newer than the app is refused with a clear message, never rewritten. `cmd_reset_layout` resets layout/appearance only — never solves, drafts, badges, chats, or editor font size.
- Docked shell: activity bar (Practice, Problems, Skill Tree, History, Settings; Agent toggle), left dock (Problems / Brief / Skill Tree / History), center editor + tab strip + embeddable brief, bottom dock (Tests / Output / Hints / History), right Agent dock. Use `minmax(0, 1fr)` and `min-width: 0` everywhere; editor stays mounted while views switch.
- All four presets work because browser + tutor ship in this pass: **Learn** (default calm), **Pair**, **Browse**, **Focus**. Every preset is a saved dock combination; custom layout can be saved as default. Responsive: <1100 px one side dock at a time; <800 px Agent overlay; 1024x680 remains usable.
- Tabs (`OpenTab`): `{ id, kind, problemId, code, editorView | editorState, result, passedCode, solvedAt, startedAt, activeMs, skipAttempt, issuedSkillId, assisted }`. Cap 8; never duplicate a problem; switching preserves undo/cursor/selection/scroll; per-tab drafts/results/timers pause when inactive or window hidden; close flushes draft first with inline reopen/undo (no modal); dirty means pending save, not "draft exists".
- Pack hot-swap: validate open tabs on `packs://updated`; keep present problems, close removed/changed ones while retaining draft for recovery with a non-blocking notice; an old tab can never submit against a new pack version.
- Accessibility baseline: shared focus-trap/return-focus primitive for profile, settings, command palette, reference diff; proper tablist/tab/tabpanel, roving activity bar, keyboard-operable separators with value announcements; live regions for run results/save errors/agent errors (throttle streamed chunks); `prefers-reduced-motion`; visible focus; keyboard-only path verified.

### 2. Themes, glass, and Apple-inspired Studio UI

- **Palettes (all in this pass):** `obsidian` (dark), `graphite` (neutral dark), `paper` (light), `sand` (warm light), plus `system` resolving to `obsidian`/`paper` by OS. New-install default `system`. Store `appearance` (`system|dark|light`) and `palette` separately so adding palettes never needs a migration. Legacy `"dark" -> obsidian`, `"light" -> paper`. Unknown palette falls back safely. Precedence: `appearance = system` always resolves to `obsidian`/`paper`; picking a palette sets `appearance` to that palette's dark/light family, so the two fields cannot conflict.
- **Material:** `solid` (default) and `glass` (opt-in, ships now). Glass applies only to **floating chrome** — menus, popovers, modals, and top bar — with one hairline specular edge and soft depth. Docks, editor, prompt, tests, and code stay opaque. Remove any "intertwined" gloss/gradient soup, neon glow, oversized shadows, or fake traffic lights.
- **Direction:** Apple-inspired clarity, generous spacing, precise type, restrained depth/motion, rounded-but-not-bubbly controls, calm color. Keep Inter/JetBrains Mono + system fallbacks; do not bundle SF Pro. Build one shared primitive set for panels, toolbars, buttons, inputs, tabs, menus, dialogs, chips.
- Resolve appearance once (`dark|light`) for `public/theme.js` first paint, `App.tsx`, CodeMirror, SkillTree/React Flow, and native Tauri `setTheme` + background color. No launch flash in any palette or `system`; follow live OS changes.
- Every palette owns all semantic tokens (text, muted, surfaces, syntax, pass/fail/warn, editor, code blocks, scrim, shadows, focus ring). Contrast audit passes AA for text/UI/status/focus; `glass` respects `prefers-reduced-transparency`, falls back to solid, never animates blur, and is checked in WebView2 at 150% DPI.
- Picker: compact Appearance group in `MoreMenu` (System/Light/Dark + palette swatches + Solid/Glass); full Settings UI owns the expanded version. Palette changes swap instantly.
- Scope guard: no custom theme editor, user CSS, animated wallpaper/shader, theme marketplace, or font downloads.

### 3. Learner leverage (not "future code" — small learner-facing feedback features)

- **Clickable tracebacks:** `TestCaseResult` gains optional `line`/`durationMs` (serde defaults) and the Python worker reports pytest `reprcrash.lineno` + duration; Output/Tests traceback frames for `solution.py` focus the editor at that line and show a transient gutter highlight (cleared on next edit). Harness/internal frames are dimmed, not hidden. If no line is available, show the message without a fake link.
- **Plain-language error headline:** local table for ~12 common beginner failures (`SyntaxError`, `IndentationError`, `NameError`, `TypeError`, `ValueError`, `IndexError`, `KeyError`, `AttributeError`, `ZeroDivisionError`, `RecursionError`, `UnboundLocalError`, timeout). One concise explanation above the raw traceback; no AI/network; raw traceback stays visible.
- **Readable editor size:** persisted 12–22 px font size, `Ctrl +` / `Ctrl -` / `Ctrl 0`, applies to editor + test output, survives layout reset.
- If failing tests already expose expected/actual, render aligned side-by-side blocks in Tests; otherwise don't change the runner for this item.

### 4. Problem browser, Tests/Hints/Output/History panels, commands, settings

- Backend catalog command returns `{ packVersion, problems: [{ id, title, slug, elo, mode, skills, state, openable, lockedSkills }] }`; never serialize `tests_py`/`reference_solution`/hidden fields. Refresh on pack update.
- Browser opening goes through backend `cmd_open_problem` with the **same reachability gate** as adaptive selection: all tagged skills unlocked-or-better, or within placement band. Out-of-band locked problems are previews and cannot open; Skill-Skip remains the only bypass and attaches craft context to that tab. Search/filter by title/slug/skill, Elo, mode, solved/state; "Adaptive next" stays one click; keep list smooth; never duplicate tabs.
- Bottom panels: Tests (all tests, pass/fail/timeout summary, elapsed, per-test duration, expected/actual, traceback, captured output; failures open by default; auto-open panel on failure without stealing editor focus; hidden-panel failure badge in action bar), Output (stdout/stderr/timeout notes, caps), Hints (progressive reveal, one shared count with brief/Alt+H), History (local attempt history: run time, pass/fail, grade, duration; add the query/schema in the migration). Worker supports selected pytest node IDs for "Re-run failed" with a full-suite fallback; "Run all" always works. A selected-node run never creates passing proof or enables Next; only a full-suite pass on the current code does. Do not regress median warm run (<80 ms target).
- Command palette (`Ctrl+Shift+P` / F1): toggle docks/activity bar, presets, open problem, new/close tab, run tests, next, compare reference, new agent chat, settings, recalibrate difficulty, reset layout. Fuzzy filter, enabled states with reasons, shortcut hints, focus trap, Escape returns focus. Use platform `Mod` (Ctrl/Cmd) abstraction; keep existing Ctrl+Enter/Alt+H/Ctrl+B; explicitly intercept/test native WebView conflicts (`Ctrl+W`, `Ctrl+Tab`, `F1`, `Ctrl +/-/0` zoom, back/forward) so window close doesn't beat tab close. Fixed shortcuts help in Settings; no custom keymap editor.
- Settings dialog (`Ctrl+,`): Editor, Appearance (palette/material/theme), Layout (presets, reset, use current as default), Practice (launch, tab behavior, recalibrate difficulty, placement explanation), AI & Agent (Loopback Ollama endpoint, FIM model, chat model, Test connection, model list, Clear all chats with inline confirm), About/Packs. Save immediately with debounced persistence + inline error strip; focus trap/scrim/Escape; restore defaults inline confirm.
- First-run/empty states: placement confirms floor/`?` before locking; no blank workbench when all tabs close (open Problems, Adaptive next, recent); hidden docks stay reachable from activity bar/palette.

### 5. Offline, startup, and performance

- Audit `commands.rs::setup` startup pack sync, background solve sync, update check: remain non-blocking, staggered/cancellable on shutdown, no user-visible offline errors. No Ollama call at startup; probe only on Agent/settings open or Test/Retry.
- Budgets (validate on target machine): editor interactive <=1.0 s cold; tab/problem switch <=100 ms; panel resize smooth; desktop initial JS <=500 kB gzip after splitting (currently ~1.2 MB). Avoid loading GSAP/shader-style heavy web code in desktop. Lazy-load Skill Tree, Agent, Check, non-essential pages.
- Airplane-mode checklist: launch, placement, open/switch tabs, starter fails, edit, hints, solve, compare, skill tree, agent with local model, close/reopen, publish fails gracefully with retry. Draft autosave/flush on tab close, hide, blur, termination. Memory budget with 8 tabs + agent open (~+150 MB documented target).

### 6. Offline tutor chat (v1)

- Rust `agent.rs`: Ollama `/api/chat` provider first (loopback `127.0.0.1`/`localhost`/`::1` only; non-loopback rejected with explanation; redirects disabled and system/env proxies bypassed), configurable chat model separate from FIM. Isolate parsing; streaming with cancel, first-token/total timeout, max response bytes; no panic on malformed NDJSON; batch UI chunks (~50 ms/frame) and ignore late chunks from stale sessions. Clean up in-flight requests on shutdown/session delete/panel close. No API keys in v1; no plain-SQLite keys.
- Persistence: agent sessions/messages in SQLite, scoped per problem by default + "New chat" and session list/resume/delete; optional global "General Python" thread; cap session/message retention and total DB growth. Deleting chats never touches solves/drafts/ratings.
- Context builder: current problem title/prompt/starter, current editor buffer, latest `RunResult` summary/failures/expected/actual, revealed hints, quick action, bounded recent chat. **Never send `tests_py` source** (no toggle), including test source lines embedded in pytest tracebacks; send test names/failure summaries/diffs only. Tag stale runs with code hash + timestamp; label "last run (stale)" and never attach another tab's result. Exclude reference solutions for every problem, other solutions, tokens/device IDs/PINs/email/cloud secrets/other sessions, and paths outside app data. Truncate by bytes with visible metadata; never silently drop latest failure. Unit-test serialized context for reference/token leaks. Toggles + context chips: include my code (default on), include last result (default on), never hidden.
- Prompt/safety: quick actions (`Explain this error`, `Give me a hint (not the answer)`, `Review my code`, `What should I try next?`, `Explain the concept`); system prompt guides questions, no complete solution before explicit ask, never auto-apply. Markdown must not render raw HTML; strip control tokens; cap output; no auto-execution of code blocks. Copy is allowed; insert-code action only if assisted rule exists.
- Study integrity: per-solve agent metadata + "Unrated practice with agent" switch in Agent header. Default: hints/explanation do not taint; any explicit insert/replace action, or the Unrated switch, sets `assisted = true` so no Elo. The flag is sticky for the attempt, persists with the draft across close/restart, and assisted solves are never published (the cloud schema cannot carry the flag). If insert action is not built/tested this pass, do not expose it; built-in hints keep current behavior. Document in UI.
- UI/setup: right dock chat, streaming/cancel/retry, error localized to panel (never global toast); setup card states (Ollama unreachable -> install/start command; model missing -> list installed models + copyable `ollama pull`, disk/size note, RAM/GPU recommendation; loading -> progress/cold-load explanation; ready). Never auto-download. Offline fallback without a model still offers deterministic next hint/latest failure summary. Empty/error/loading states keyboard accessible.
- Tests: mock local HTTP server for streaming chunks, cancel, timeout, malformed JSON, unreachable, missing model, late chunks; redaction tests; local prompt eval (10+ representative turns) asserts no reference solution in logs, no auto-submit IPC, no secrets, and rubric quality; manual offline test with Ollama stopped.

### 7. Check loop, history, scratchpad, local `.py` files

- **Test reporting contract/worker:** add `durationMs?: number` and `line?: number | null` (the same fields as §3; implement once) to `TestCaseResult` with serde defaults; Python worker populates from pytest report duration and `reprcrash.lineno`; update TS/Rust mirrors/RunPanel together. "Run all" always available; "Re-run failed" passes selected node IDs to worker with full-suite fallback.
- **Check action:** add `cmd_check_submission` in mirrored TS/Rust IPC; read-only and separate from `cmd_run_code`/passing proof/Next state (must not reset timers, consume proof, or alter Next). Runs: Python compile/syntax check, full problem test suite (must pass), advisory AST checks (unused imports, bare `except:`, mutable defaults, shadowed builtins, unreachable/empty functions — warnings only, never fail style). Report includes required tests, runtime, warnings, code size, problem, pack version, timestamp, hints/agent usage. Report goes stale immediately on editor hash change; stale report cannot export as passing. Copy report + export solution/report to explicit local save path; no cloud upload. Only Next submits a grade.
- **History:** local attempt history per problem and run history panel, backed by schema added in the migration (run time, pass/fail, grade, duration); bounded retention.
- **Scratchpad tab:** workbench tab not tied to 200 problems/rating. Uses local Python worker with 2.5 s timeout/output caps via a new IPC command (do not overload `cmd_run_code`), Ctrl+Enter run, stdout/stderr/result in bottom panel, saved local scratch draft with clear/delete. Clearly labeled local user code with OS user permissions; no package install UI; no auto-run of agent code.
- **Local `.py` Playground:** minimal local file mode separate from rated pack: `File > Open/New/Save/Save As` via Rust command with explicit user-selected path (no arbitrary WebView path access), recent/open files in left dock, dirty/save errors inline, run with optional argv + stdin, output in bottom panel with same timeout/output caps and trust warning. Single-file open/save only; no folder tree/multi-root; external file changes reconciled or clearly warned; local files never enter `local_solves`, Elo, skill tree, or sync by default. Tests: round-trip, permission error, dirty state, argv/stdin, timeout/caps, no rating side effects.
- **Check loop polish:** timeout explanation + first-point-of-failure hint; "Continue" restores last problem, tab, cursor, panels, draft; local vs public solves explicit ("N solves ready to publish"); update landing/docs screenshots/copy.

### 8. Verification, hardening, docs, release

- Keep a repo audit script for all 200 problems: reference 200/200 pass, starter 200/200 fail; run in CI.
- Tests: Rust unit tests for migrations/clamps/theme mapping/locks/rating/agent redaction/check report; frontend tests for prefs migration, tabs/timers, command palette, agent context chips, error headline table, traceback parsing (Vitest or lightweight harness); extend `smoke_verify.mjs` for preferences migration, lock enforcement, agent mock server, desktop DB migration; desktop regression harness (real WebView/CDP or tauri-driver) at 1024x680, 1280x800, 1440x900 for layout, themes/palettes/material, focus traps, panel combinations, long lines; profile modal + layout regression still pass.
- Release checks: full `node tests/smoke_verify.mjs`; `cargo test`; `tsc`; web/desktop builds; 200-problem audit; contrast/performance checks; cross-platform Windows 150% DPI + Linux `.deb` paths; downgrade refusal test; airplane checklist.
- Docs: update `HANDOFF.md`, `CONTINUE.md`, `PLAN.md` (mark superseded/sync), keyboard shortcuts, Ollama setup/privacy, known limits, local file/scratchpad trust note. Update `CLAUDE.md` verify commands if new test scripts are added.
- Release: build Windows `.exe` and Linux `.deb` via release workflow/Linux environment (not inventing local Docker), tag final combined release as **v0.43.0 "Studio"** (pre-flight v0.42.1 tag/push/artifacts handled separately).

## Data and file map (touch together)

| Area | Primary files |
|---|---|
| Contracts/IPC | `packages/contracts/src/types.ts`, `apps/desktop/src-tauri/src/contracts.rs`, `lib.rs`, `apps/desktop/src/ipc.ts`, `apps/desktop/src-tauri/src/commands.rs` |
| SQLite/migrations | `apps/desktop/src-tauri/src/db.rs` (prefs v2, layout, AI settings, sessions/messages, attempt/run history, check report cache if needed) |
| Shell/layout | `apps/desktop/src/App.tsx`, `styles/app.css`, `styles/workspace.css`, new `features/workspace/*`, `features/problems/*`, `features/settings/*`, `features/commands/*`, `features/editor/EditorTabs.tsx` |
| Editor/state | `apps/desktop/src/features/editor/CodeWorkspace.tsx`, `ActionBar.tsx`, `RunPanel.tsx`, `cmSetup.ts`, `passGrades.ts`, new `Workbench`/tab manager |
| Theme | `packages/ui/src/tokens.css`, `packages/ui/src/skilltree/*`, `apps/desktop/public/theme.js`, `App.tsx`, `cmSetup.ts`, `commands.rs::apply_theme`, `app.css`/`workspace.css` |
| Python/Check | `apps/desktop/src-tauri/src/python_worker.rs`, `commands.rs`, `contracts.rs`, `types.ts`, `RunPanel.tsx`, new Tests/Output/History panels, error headline/traceback helpers |
| Agent | new `apps/desktop/src-tauri/src/agent.rs`, `commands.rs`, `db.rs`, `contracts.rs`, `types.ts`, new `apps/desktop/src/features/agent/*` |
| Tests | `tests/layout_regression.mjs`, `tests/profile_modal.mjs`, `tests/smoke_verify.mjs`, new `tests/grade_mapping.mjs`, new theme/agent/check/desktop harnesses, `tests/audit_pack.mjs`/`scripts/audit_pack.py` |

## Recommended implementation order (inside the one pass)

1. **Foundations:** contracts/IPC + preference/theme/AI schema (including `TestCaseResult` line/duration, attempt history, `assisted`, agent sessions) + one SQLite migration + reset layout + shared focus trap/tokens/primitives. Freeze types before UI work.
2. **Workbench shell + Studio theme:** docked shell, all four presets (Pair's Agent dock is a placeholder until step 5), bottom dock hosting existing run output (rich panels land in step 6), palette/material system, first-paint theme, learner font size. Verify layout/theme harness.
3. **Browser + tabs:** catalog/open-problem gating, Workbench/OpenTab/editor lifecycle, timers/drafts/pack reconciliation, tab strip, Problems dock, browser tests.
4. **Commands/settings/first-run/offline:** palette, shortcuts, Settings dialog (live AI controls and agent commands land in step 5), empty states, startup audit, splitting/perf.
5. **Tutor backend + UI:** provider/persistence/context/redaction/mock tests, then Agent dock setup/streaming/quick actions/evals; enable Pair preset fully.
6. **Check loop + worker reporting:** `TestCaseResult` line/duration + selected-node reruns; Tests/Output/Hints/History panels; clickable tracebacks/error headline; `cmd_check_submission`/report/stale/export; scratchpad; local `.py` Playground.
7. **Hardening + release:** full test matrix/audit, docs, cross-platform checks, build `.exe`/`.deb`, tag.

Rules for execution: one writer per shared hot file at a time (`types.ts`, `contracts.rs`, `commands.rs`, `App.tsx`, `CodeWorkspace.tsx`, `db.rs`); contracts/migrations land before dependents; each packet self-reviews and runs tests before handoff; no red handoffs; Binary/network-heavy work (Neon/expensive model) only receives a clean, tested commit and a narrow task. `EXECUTION.md` still applies for check commands and worker discipline.

## Cut line if time runs out

Must ship first: workbench/shell/prefs/theme foundation, browser/tabs, settings, tutor chat, rich Tests + read-only Check. Defer in this order if blocked: local `.py` Playground (keep scratchpad + honest copy), extra palettes/glass (keep solid + obsidian/paper/system), static AST warnings, expected/actual polish. Never cut lock/gating, agent redaction, rating rules, or migrations.

## Settled decisions (no need to re-ask)

- P0-5 option 1; default Next/Ctrl+Enter = `hard` (no bonus), explicit "That was easy" = `easy` (+50), as in Non-negotiables.
- Solid default; glass opt-in and included in this pass. All four palettes + system included.
- Tabs default on; "open in current tab" is the default setting.
- Agent v1 read-only, no tools/insert/auto-submit; hints/explanation don't taint a solve; explicit insert (if exposed) uses `assisted = true`; no insert action unless rule + tests exist.
- Local `.py` files are a minimal single-file Local Playground, not a full IDE; never rated/synced.
- Static checks advisory-only.
- Placement-floor redesign remains v0.47+; don't block this pass.

## Audit notes (Claude Opus 5.6)

Reviewed from this document alone; no code was checked. The direction is sound and implementable. Resolve the two blockers before their steps begin.

**Blocker**

1. **Repeat-solve rating (before step 3).** The browser lets learners reopen solved and low-Elo problems, but the plan never says whether a re-solve earns Elo or another +50. Confirm the existing rule and add a test. Recommended: at most one award per problem; later solves update FSRS/history only.
2. **Tutor answers versus rated solves (before step 5).** The tutor may give a full solution on explicit request, and Copy is allowed, yet only insert/replace taints. A learner can paste that answer for full Elo. Recommended: v1 refuses full solutions unless Unrated practice is on. Prompting alone will not enforce this perfectly, so state the limit in the UI.

**Should-fix**

3. **Build order defeats the cut line.** Glass and the extra palettes are first to go after Playground, but are built in step 2. Build `obsidian`/`paper`/`system` + solid first; move `graphite`/`sand`/glass after the Check work, then Playground last.
4. **Worker reporting before tutor.** Tutor context uses failure details and expected/actual. Move the worker reporting and Tests panel part of step 6 ahead of step 5.
5. **Tutor has no fallback.** It is the riskiest must-ship item. If it blocks release, hide Agent and Pair instead of shipping a dead dock or holding the release.
6. **Worker isolation.** Scratchpad, Playground and rated runs must not share interpreter state: a monkeypatch could affect a later rated result. Use a fresh process for unrated code, and define queueing/cancellation when several tabs run.
7. **Result binding.** Key every run/check result by tab ID, code hash and pack version; drop late results on mismatch. Revalidate pack version and reachability when Continue restores tabs.
8. **Ollama cloud models.** A loopback endpoint can still proxy cloud-hosted models, sending code off-device. Exclude them, or label them and require consent, for both chat and FIM.
9. **Tab edge cases.** Define opening a ninth tab (suggest an inline "close a tab" notice, no silent eviction), whether scratch/local tabs count toward the cap, and nullable `problemId` for them. "Open in current tab" must flush the draft and not silently discard a Skill-Skip attempt.
10. **Sync boundary.** Keep chats, attempt history, agent metadata and check reports local-only. Keep contract additions optional so older cloud payloads still parse.

**Optional**

11. Trim the visual matrix: all palettes at one viewport, all viewports in one dark and one light palette, glass only at 150% DPI.
12. Run steps sequentially, one tested commit each. Give each worker Non-negotiables, its step and the relevant feature section, not this whole file.
13. Clarify "Binary/network-heavy work (Neon/expensive model)" in the execution rules; its meaning is unclear.

**Cut line:** safe once items 3 and 5 are applied. Also classify scratchpad, attempt history and "Re-run failed", which appear in neither the must-ship nor the defer list (scratchpad is only implied). Suggested defer order after Playground: scratchpad, then "Re-run failed". Keep the attempt-history schema in the single migration even if its UI slips.

**Edited inline:** `tests_py` exclusion, grade wording, duplicate reporting fields, partial-run proof, `assisted` persistence/publishing, active timer field, zoom shortcuts, theme precedence, loopback redirects/proxies, DB backup/downgrade, and step 1/2/4 dependencies.
