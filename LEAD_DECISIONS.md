# Lead decisions — v0.43.0 "Studio"

Overrides `NEXT_PASS.md` where they differ. Workers: read only the sections your packet names.

## D1. Repeat-solve Elo (blocker 1): best value per problem

Each problem contributes **one** credit: the best unassisted credit ever earned on it. Re-solving never stacks a second award or a second +50. A later `easy` can raise an earlier `hard` credit by 50 once; a later `hard` or `fail` changes nothing visible.
"First award only" was rejected: it would lower ratings of users whose history is hard-then-easy, and it would change the frozen `elo.ts` / `elo_engine.rs` / cloud rule. No engine change; tests pin it in Rust and TS.

## D2. Tutor and full solutions (blocker 2)

- `unrated` off: the system prompt refuses complete solutions and offers a hint instead. `unrated` on: full solutions are allowed.
- "Unrated practice" is **backend-owned and sticky**: `attempt_state.assisted` in SQLite, set by `cmd_set_unrated`, never unset by the UI, cleared only when the attempt is graded. `submit_rating` ORs it with the IPC argument, so the webview cannot drop it.
- Limit, stated in the Agent panel: "The tutor is asked not to give full solutions while this problem is rated. A local model can slip, and Elodev can't detect pasted code." Prompting is not enforcement; no paste detection.
- Tests: prompt selection by flag; sticky flag survives reopen; assisted solve gives 0 Elo; no insert/apply action exists.

## D3. Assisted solves stay local

`NEXT_PASS.md` says the cloud cannot carry the flag; in fact `ClaimSolveItem.assisted` and `verified_solves.assisted` exist. The product rule still stands: assisted solves are not published (`unsynced_*` queries filter `assisted = 0`). The frozen cloud contract is unchanged. Chats, run history, attempt state and check reports are also local only.

## D4. Order and cut line

Foundations -> shell + obsidian/paper/system, solid -> browser/tabs -> commands/settings/first-run/offline -> worker reporting, Tests, Check, scratchpad -> tutor -> graphite/sand/glass -> Playground -> hardening/release.

| Class | Items |
|---|---|
| Must ship | migrations, prefs v2, shell/presets, base theme, tabs/browser/gating, settings, palette, rich Tests, read-only Check, tutor, attempt-history **schema + recording** |
| Should ship, cut in this order | 1 Playground, 2 glass, 3 graphite/sand, 4 scratchpad, 5 re-run failed, 6 static AST warnings, 7 History panel UI, 8 expected/actual polish |
| Never cut | lock gating, agent redaction, rating rules, migrations |

If the tutor is not releasable, hide Agent and the Pair preset (`AGENT_ENABLED` constant); do not hold the release.

## D5. Architecture

- **One `CodeWorkspace` instance per tab**, all mounted, inactive ones hidden with `active={false}`. It already owns timers, draft, results and passing proof per problem, so this gives isolation and undo/cursor survival without lifting state.
- The workspace renders its brief, tests, output, hints into docks through `DockPortal` (`features/workspace/DockSlots.tsx`). Only the active tab portals.
- **Attempt context is backend-owned.** `attempt_state(problem_id, skip_attempt, skill_id, assisted)` is written when a problem is served and cleared when graded. `cmd_open_problem` restores it, so Skill-Skip and assisted survive restart and the webview cannot invent them.
- **Open tabs live in `WorkbenchSession`, not preferences**: reset layout cannot close tabs, and tab churn never rewrites preferences.
- New Rust commands live in their own modules (`catalog.rs`, `workbench.rs`, `agent.rs`, `check.rs`, `local_files.rs`), pre-registered as stubs in the contract commit, so later packets do not fight over `commands.rs`/`lib.rs`.
- Every run uses a fresh Python process (already true: workers are never reused), so unrated code cannot affect a rated result. Runs are independent per tab; the UI blocks a second run in the same tab only.
- Results are bound to tab, code and `packVersion`. Rust rejects a run or submit with a stale `packVersion`.
- `TestCaseResult.line` is the deepest **solution.py** frame, not raw `reprcrash.lineno` (which usually points into the test file). No such frame means `null` and no link. Frame source text is sent only for solution.py.
- Selected-test runs set `partial: true`, never record proof, never enable Next.
- File dialogs run in Rust (`tauri-plugin-dialog`); the webview only holds opaque file ids.
- Ollama: loopback only, redirects and proxies off. Cloud-proxied models (`remote_host`/`remote_model` in `/api/tags`, or a `cloud` tag) are excluded for chat and FIM. No consent toggle in v1.
- Ninth tab: refused with an inline notice, never silent eviction. Scratch and local tabs count toward the cap. "Open in current tab" flushes the draft first, and opens a new tab instead when the current one is an unfinished Skill-Skip.

## D6. Quality checklist (every packet)

1. Diff contains only owned files; no `manifest.json`, `packs/`, `resources/`, `dist/`.
2. TS and Rust mirrors agree, including defaults and optional fields.
3. `cargo test` if Rust changed; `tsc` + desktop build + the three browser harnesses if UI changed; all green.
4. New behaviour has a test that fails without it, including one failure or edge path.
5. Visible Elo cannot fall; locked problems cannot open; no proof from partial runs, Check or scratch.
6. No `referenceSolution`, test source, token, PIN, device id or email in new payloads, prompts or logs.
7. Nothing new blocks startup; no Ollama call before the user opens Agent, settings or ghost text.
8. Keyboard reachable, visible focus, accessible name, `prefers-reduced-motion`; no blocking modal in the solve loop.
9. Colours only from tokens; `min-width: 0` in every flex/grid child that holds text or code.
10. Plain, short UI copy. No dead buttons: a feature that is not wired is not shown.
