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
| Desktop UI (React) | Verified in the real Tauri window: placement, run, Alt+1/2, autocomplete, timeout, skill-skip, profile |
| Rust backend (10 modules) | `cargo test` 44/44 on 2026-12-18. `sync_client.rs` and `contracts.rs` changed on 2026-12-19 and have not been compiled since |
| Harsh review | `VERDICT: APPROVED` on 2026-12-18, third pass; every HIGH and MEDIUM patched |
| Installer | Built and signed 2026-12-18: `apps/desktop/src-tauri/target/release/bundle/nsis/Elodev_1.0.0_x64-setup.exe` |
| Git | Initial commit on `main`. Nothing deployed |

## Remaining steps, in order
1. ~~Rust tests~~ done 2026-12-18. To rerun: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml 2>&1 | grep -E "^(error|warning)|panicked|-->|test result|FAILED|left:|right:"`. Fix only what it names in `apps/desktop/src-tauri/src/`. First build takes several minutes: run it in the background.
2. ~~Full smoke~~ 25/25 on 2026-12-18. To rerun: `node tests/smoke_verify.mjs` (includes cargo test; expects passing tests in elo_engine, python_worker, pack_loader, db, sync_client). Must be 0 failed.
3. ~~Run the desktop app~~ done; layout fixes after that were type-checked. To rerun: `cd apps/desktop && pnpm tauri dev`. Check: placement bar, run with Ctrl+Enter, Alt+1 / Alt+2 loads next problem, skill tree launch strip, profile drawer, autocomplete. Fix what breaks (`apps/desktop/src/App.tsx`, `src/features/*`).
4. ~~Installer~~ done. To rebuild: `cd apps/desktop && pnpm tauri build --bundles nsis`. Needs env `TAURI_SIGNING_PRIVATE_KEY` = contents of `C:\Users\Hype G12\.tauri\elodev.key` and an empty `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Never print or commit that key.
5. ~~Harsh reviewer~~ approved.
6. ~~Patch~~ done.
7. ~~`HANDOFF.md`~~ written; keep it under 2 KB if facts change.
8. **Open.** Ask Josef before committing, pushing, deploying or creating cloud resources.

## Machine facts
- Windows 11. VS Build Tools + SDK 22621 installed 2026-12-18. `rustup override` sets MSVC for this repo; the GNU toolchain cannot link here.
- `node apps/desktop/src-tauri/scripts/fetch_libsodium.mjs` must have run before cargo on Windows (done; writes git-ignored `.cargo/config.toml`). `resources/python` and `resources/elodev-core.zip` are already staged.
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
- The editor stays mounted behind the skill tree, so switching views keeps the code.
