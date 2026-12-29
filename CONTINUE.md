# CONTINUE: finish the Elodev build

Start a new session with: `Read CONTINUE.md and finish the remaining steps.`

## Read first (nothing else up front)
1. This file. (`CLAUDE.md` loads by itself.)
2. Then only the file each step names. Do not scan the repo, `packs/`, `manifest.json` (123 KB), `Cargo.lock`, or `target/`.

Contract lookups, grep rather than read whole: `packages/contracts/src/types.ts`, `apps/desktop/src-tauri/src/contracts.rs`, `apps/cloud/src/schema.sql`.

## State (update as steps finish)
| Area | State |
|---|---|
| Contracts, web (7 pages), Worker, MCP | Done. Sign-in is direct Google + GitHub OAuth in the Worker since 2026-12-19 |
| Sandbox | Docker Compose + `cloudflared`, sized for Tencent Lighthouse Jakarta (2 vCPU / 2 GB, amd64). Payload suite passed under the compose capabilities in Linux namespaces; not yet run in Docker |
| Desktop UI (React) | Cut down to prompt, editor and one Run/Next button for 0.42.0; checked in a real debug build on 2026-12-29 |
| Version | 0.42.0 built and tested on branch `v0.42.0-super-pass`, uncommitted; problem pack 1.0.1. Results dated before 2026-12-29 predate it |
| Rust backend | 0.42.0 done; `cargo test` 61/61 on 2026-12-29 |
| Harsh review | `VERDICT: APPROVED` on 2026-12-18, third pass, before 0.42.0 |
| Installer | No 0.42.0 build recorded |
| Git | Tags `v0.4` and `v0.41` exist; `v0.42.0` is not tagged |

## Remaining steps, in order
1. Rust tests: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml 2>&1 | grep -E "^(error|warning)|panicked|-->|test result|FAILED|left:|right:"`. First build takes several minutes: run it in the background.
2. Type-check and build: `pnpm -r exec tsc --noEmit`, `pnpm --filter @elodev/web build`, `pnpm --filter @elodev/desktop build`.
3. Smoke: `node tests/smoke_verify.mjs` (includes cargo test). Must be 0 failed.
4. Run the desktop app: `cd apps/desktop && pnpm tauri dev`. Check: placement row, Ctrl+Enter runs and then moves on after a solve, the ⋯ menu, skill tree, profile drawer, autocomplete.
5. Installer: `cd apps/desktop && pnpm tauri build --bundles nsis`. Needs env `TAURI_SIGNING_PRIVATE_KEY` (the updater private key; on the original build machine: `C:\Users\Hype G12\.tauri\elodev.key`) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Never print or commit that key.
6. Deploy and tag `v0.42.0` as in `HANDOFF.md`; keep that file short.
7. **Open.** Ask Josef before committing, pushing, deploying or creating cloud resources.

## Machine facts
- Windows 11. VS Build Tools + SDK 22621 installed 2026-12-18. The library is `rlib` only: as a `cdylib` it has too many exports for the GNU linker.
- `resources/python` is staged. `resources/elodev-core.zip` is staged for pack 1.0.1 (`apps/desktop/src-tauri/scripts/stage_root_pack.mjs`).
- `pnpm` 9.15.9 is global. Never run `taskkill /IM python.exe`: it kills Josef's own jobs.

## Decisions already made (do not redo)
- Solve credit is clamped to the placement floor, in both `elo.ts` and `elo_engine.rs`; without it an easy solve could lower Elo.
- Approved staging items reach `problems_live` only at publish, so a withdrawn one never ships.
- `ClaimSolveItem.skillId` carries the skipped skill, so the cloud credits only that skill and its ancestors.
- Provisional players are hidden from the leaderboard.
- On Windows without symlink rights the Python worker continues without the link (`elo_086`, `elo_118`).
- A disarmed PIN means agent force-publish is off, not unprotected.
- Measured run time: 44 ms median when idle, so the "<80ms" claim on the landing page holds.
- `f-strings` is left out of the skill tree: it has no problems.
- Deploy facts and known limits live in `HANDOFF.md`.
- The sandbox runner is root on purpose: each slot gets its own uid, and everything that uid owns is killed after each item. It refuses to start otherwise (except in dev mode). It needs exactly SETUID, SETGID, CHOWN, DAC_OVERRIDE and FOWNER; without DAC_OVERRIDE every verification fails.
- The desktop keeps its own PKCE challenge on the loopback leg (`oauth_states.desktop_challenge`), so a stolen one-time code is useless.
- Public handles are derived from the GitHub login or Google name; there is no handle picker.
- The PIN attempt counter is shared by all MCP callers, not per IP.
- Activating a release restores `problems_live` and `skills_tree` from its zip, dropping unpublished skill edits.
- Minimal screen, at Josef's request: no status bar, minimap or shortcut badges. Extra controls go in the ⋯ menu; hints and Skip appear when asked for or after three failed runs.
- The editor stays mounted behind the skill tree, so switching views keeps the code.
