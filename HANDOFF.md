# Deploy Elodev

Run from the repo root. First confirm the GitHub repo name: `josefyang/elodev` is assumed in `apps/cloud/wrangler.jsonc`, `tauri.conf.json`, `updater.rs` and `apps/web/src/App.tsx`.

## 1. Sandbox (Fly.io)
```
cd infra/sandbox
fly apps create elodev-sandbox
fly secrets set SANDBOX_SECRET=<random>
fly deploy
```

## 2. Cloudflare
```
npx wrangler d1 create elodev
npx wrangler r2 bucket create elodev-packs
```
Add the printed `database_id` to `d1_databases` in `apps/cloud/wrangler.jsonc`, then:
```
pnpm --filter @elodev/cloud db:apply:remote
node scripts/seed_root_pack.mjs --remote
pnpm cf:deploy
```
Set each secret from `apps/cloud` with `npx wrangler secret put <NAME>`:
`CF_ACCESS_TEAM_DOMAIN` `CF_ACCESS_AUD` `SUPABASE_URL` `SUPABASE_ANON_KEY` `JWT_SIGNING_SECRET` (32+ chars) `SANDBOX_SECRET` (same as Fly) `ADMIN_MCP_TOKEN` (16+ chars) `PIN_ATTEMPT_PEPPER`

- Cloudflare Access: one app covering `/admin*` and `/api/admin/*`.
- Supabase: enable Google and GitHub; allow redirect `https://elodev.josefyang.com/claim**`.

## 3. Desktop release
GitHub Actions secrets: `TAURI_SIGNING_PRIVATE_KEY` (contents of `~/.tauri/elodev.key`; back it up, losing it ends auto-updates) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (empty).
```
git tag v1.0.0 && git push origin v1.0.0
```

## Known limits
- Submitted code shares a process with pytest, so a cheater could fake a pass.
- The sandbox per-user isolation was checked by hand in WSL, not in CI: smoke runs it in dev mode.
- Not yet tested: Docker image, `.deb`, and live Supabase, Access, Fly and remote seeding.
