# Elodev Coding Pass — Execution Brief

`PLAN.md` is the source of truth for scope and acceptance. This file is the source of truth for model routing, work packets, concurrency, and handoffs. Do not re-plan or re-litigate settled items.

## Model roles and budget

- **Orchestrator:** DeepSeek high (`opencode/vercel/deepseek/deepseek-v4.1-flash-1214`, high). Owns gate order, worktrees, merges, final verification, and user questions. Never merges an unverified branch.
- **Writers:** DeepSeek high. One packet per writer in its own worktree/branch. Make the change, self-review, run checks, commit, and hand off. No red commits.
- **Verifier:** DeepSeek high. Independent check of another writer's commit: inspect the diff, re-run the required checks on a clean checkout, try the failure/edge path. Do not trust the writer's summary.
- **Neon:** `antigravity/gemini-4-neon`, high. Reserved for **one bounded packet only**: review + minimal fix of the finished workbench/tab-state core after PR 4 is working, tested, and self-reviewed. See "Neon packet" below. Optional second use only if the orchestrator is genuinely blocked on a hard design fork and asks the user first. No Neon for boilerplate, exploration, build errors, docs, tests, or general review.

**Concurrency cap:** at most **4 running subagents at once**, including Neon when active. Recommended mix: 3 writers + 1 verifier. The main thread is the orchestrator. When Neon is active, it takes one slot. Never start a fifth child.

## Hard rules for every worker

- Read only the packet's `PLAN.md` section, assigned files, and directly relevant contract/test files. Do not read the whole repo or the whole 200-problem pack.
- Do not modify `manifest.json`, `packs/`, or frozen contract values unless the packet explicitly requires a mirrored contract change.
- Contracts are mirrored TS + Rust: `packages/contracts/src/types.ts`, `apps/desktop/src-tauri/src/contracts.rs`, `apps/desktop/src-tauri/src/lib.rs`, `apps/desktop/src/ipc.ts`, `apps/desktop/src-tauri/src/commands.rs`.
- Visible Elo stays monotonic. Never add code that lowers it.
- Never send `reference_solution`, `tests_py` source, PINs, tokens, API keys, or other sessions' chats to the WebView/agent. Never log secrets.
- Offline-path changes must not block launch, editing, tests, hints, or opening a problem.
- No blocking modals in the solve loop. No pack regeneration. No cloud dependency for layout or agent.
- One active writer per hot file per wave: `App.tsx`, `CodeWorkspace.tsx`, `app.css`, `commands.rs`, `contracts.rs`, `types.ts`. Use separate worktrees for parallel packets; merge sequentially through the orchestrator.
- If blocked after one focused retry, stop and report the exact error. Do not burn tokens on speculation.
- Docker is not installed here, so `infra/sandbox/test_isolation.sh` cannot run. Never claim it ran. The staged `apps/desktop/src-tauri/resources` files are local/gitignored; never commit them.

## Baseline and checks

Baseline before this pass: typecheck, web/desktop builds, Rust tests, and `smoke_verify.mjs --no-rust` were green. Full smoke had a Windows verifier timing failure; P0-8 owns stabilizing it.

Use:

```powershell
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
npx pnpm@9.15.9 -r exec tsc --noEmit
npx pnpm@9.15.9 --filter @elodev/web build
npx pnpm@9.15.9 --filter @elodev/desktop build
node tests/smoke_verify.mjs --no-rust
node tests/smoke_verify.mjs   # release gates, after P0-8
```

Workers run targeted tests plus the typecheck/build/Rust checks their packet can affect. The orchestrator runs the full gate suite before every tag. For PR 1 and PR 3+, also run the desktop layout harness at 1024x680, 1280x800, and 1440x900.

## Order and release gates

Follow the PR slices in `PLAN.md`. Within a gate, parallelize only packets with disjoint file ownership.

| Gate | Work | Release | Exit condition |
|---|---|---|---|
| 0a | PR 1: P0-1 + layout regression harness | — | Long-line containment verified in built desktop app; checks green |
| 0b | PR 2: P0-2 through P0-8 | v0.42.1 | P0-5 gate answered; lock tests pass; full smoke stable or fails clearly within budget |
| 1 | PR 3: P1-1, P1-2, P1-4 core, P1-6 presets, P1-9 | v0.43.0 | Preference migration from v1/v2; shell/presets/a11y green; no browser yet |
| 2 | PR 4: P1-3 + catalog/open-problem commands | — | Browser cannot bypass locks; tabs/timers/pack reconciliation tested; **then Neon workbench review** |
| 3 | PR 5: P1-5, P1-7, P1-8, P4-1 | v0.44.0 | Settings/palette persistence; offline/startup budget verified |
| 4 | PR 6: P2-1, P2-2, P2-3 | — | Mock-server + redaction tests pass; no startup Ollama probe; assisted gate answered |
| 5 | PR 7: P2-4, P2-5 | v0.45.0 | Agent setup/streaming/cancel UX; evals have no reference leak or auto-submit |
| 6 | PR 8: P3-1, P3-2, P3-4 | — | Read-only Check does not consume pass proof; rich test report/history |
| 7 | PR 9: P3-3, P3-5 | — | P3-5 scope gate answered; scratchpad/local files isolated from rating |
| 8 | PR 10: P4-2 through P4-5 | v0.46.0 | Desktop regression suite, migrations, docs, cross-platform checks |

Do not start Phase 1 in parallel with unresolved P0 work. Do not tag a release with a failing gate.

## Work packet template

Give each writer only this:

```text
Model: opencode/vercel/deepseek/deepseek-v4.1-flash-1214 (high)
Scope: PLAN.md <section IDs>
Base: <commit SHA> / branch <name>
Own these files: <list>
Read first: PLAN.md <section IDs>; <specific files>
Do: <3-6 concrete outcomes and invariants>
Do not: <boundaries and hot-file ownership>
Checks that must pass: <targeted tests + commands>
Self-review before returning: inspect full diff; test an edge/failure path; verify contracts/redaction rules above.
Return: commit SHA, changed files, exact checks + results, known risks, open questions. No uncommitted work.
```

Split backend/frontend work when they do not share hot files. For example, in PR 2 a Rust lock-enforcement packet can run beside a modal packet and the P0-8 smoke investigation; UI lock work and placement/rating changes wait for their shared files to be free. The orchestrator assigns exact packets per wave.

## DeepSeek self-review loop

A packet is not ready to hand off until the writer has:

1. Inspected the complete diff for unrelated edits, generated files, and pack changes.
2. Confirmed TS/Rust mirrors and defaults agree for any contract/pref change.
3. Run the required checks and tested at least one failure/edge path, not just the happy path.
4. Checked no hidden/reference fields, secrets, or other sessions' data cross the boundary.
5. Committed on its packet branch and returned SHA + exact check output.

The verifier re-runs the checks on a clean checkout before the orchestrator merges. Failures return to the original writer; do not forward red code to Neon.

## Neon packet

**Only trigger:** PR 4 is complete as a clean commit, PR 3 is merged, DeepSeek self-review is done, and the typecheck, desktop build, workbench tests, and layout harness are green.

**Reserved scope:** correctness review + minimal patch for the workbench/tab-state core:

- `OpenTab` state and one-editor-per-tab or cached-`EditorState` lifecycle; undo/cursor/selection/scroll survive switching.
- Per-tab paused elapsed timers, drafts, results, solve status, skip/skill context, and `assisted` state without cross-tab contamination.
- Pack hot-swap reconciliation and stale-submit prevention.
- Browser/`cmd_open_problem` reachability gating staying consistent with P0-2.

**Context allowed (nothing else):**

- Base and head commit SHAs; `git diff --stat` and the targeted diff for the workbench files.
- Exact file list; passing command summary; 3-5 specific risk questions.
- The P1-2/P1-3 constraints copied from `PLAN.md`.
- Instruction: do not explore the repo, do not redesign, do not refactor broadly, do not add scope.

**Output:** ranked findings (blocker / should-fix / nit), a minimal high-confidence patch only if needed, tests run, and any follow-up DeepSeek must implement. If findings need broad rework, Neon returns recommendations only. DeepSeek applies follow-ups; the orchestrator re-runs the full gate. Do not start a second Neon pass without user approval.

## User decision gates

Ask only when the gate is next; include a recommendation.

- **Before P0-5:** FSRS/grade mapping. Plan recommendation: default `Next`/`Ctrl+Enter` submits `hard` with no bonus; explicit `Easy` submits `easy` (+50); test the conservative FSRS schedule. Alternative: two-choice `Easy`/`Hard` bar with no default bonus.
- **Before P2-3/P2-4:** exact `assisted = true` rule for agent use and default chat model. Recommendation in `PLAN.md`; v1 has no insert-code action unless the rule and tests exist.
- **Before PR 9 (P3-5):** are local `.py` files with open/save/argv/stdin in scope, or scratchpad only? If unanswered, stop PR 9 at P3-3 and keep copy honest.

Settled defaults (do not reopen unless the user says so): tabs on with `open in current tab` as the default setting; static checks advisory-only; agent v1 is read-only tutor chat with no model-initiated tools; placement-floor redesign is deferred to v0.47+; reset layout never touches solves/drafts/badges/chats.

## Launch state

First packet is PR 1 (P0-1 + low-cost layout regression harness). Begin there. Do not wait for later gates, and stop to ask only when a gate above is next.
