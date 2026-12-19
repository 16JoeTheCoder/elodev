# Elodev monorepo

- pnpm workspace (`npx pnpm@9.15.9` if pnpm is not on PATH). Packages: `packages/contracts` (frozen types + shared Elo rules), `packages/ui` (tokens.css + SkillTreeCanvas), `apps/desktop` (Tauri v2 + bundled Python), `apps/web` (SPA), `apps/cloud` (single Cloudflare Worker serving `apps/web/dist` + API + `/mcp`), `infra/sandbox` (Docker Compose verifier behind a Cloudflare Tunnel).
- Repo-root `manifest.json` + `packs/` is the verified 200-problem source of truth. Never regenerate problems. On-disk pack JSON is snake_case; wire JSON is camelCase.
- Contracts are frozen: `packages/contracts/src/types.ts`, `elo.ts`, `skill_tree.json`, `badges.json`, `apps/desktop/src-tauri/src/contracts.rs`, `apps/cloud/src/schema.sql`. Change TS and Rust mirrors together (`elo.ts` ⇔ `elo_engine.rs`).
- Visible Elo is monotonic and history-derived; never add code that lowers it.
- No Electron, Pyodide, ORMs, McpAgent/SSE, Durable Objects, Node-only zip libs in the Worker (use fflate), custom URI schemes, or blocking modals in the solve loop. Never log PINs or tokens.
- Verify: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`, `pnpm -r exec tsc --noEmit`, `pnpm --filter @elodev/web build`, `pnpm --filter @elodev/desktop build`, `node tests/smoke_verify.mjs`, `bash infra/sandbox/test_isolation.sh` (needs Docker).
