# Deploy Elodev

Merge to `main` first; the server clones it.

## 1. Cloudflare Zero Trust
- Tunnel: create one, copy its token, route `elodev-sandbox.josefyang.com` → `http://sandbox:8080` (matches `SANDBOX_URL` in `apps/cloud/wrangler.jsonc` and is covered by Free Universal SSL).
- Access app on `/admin*` and `/api/admin/*`; note its AUD.
- Optional: Access service token on the sandbox host; set `SANDBOX_CF_ACCESS_ID` and `SANDBOX_CF_ACCESS_SECRET`.

## 2. OAuth callbacks
`https://elodev.josefyang.com/api/auth/callback/google` and `/github`

## 3. Tencent Cloud Lighthouse (Jakarta, 2 vCPU / 2 GB, `amd64`, Docker CE)
Console firewall: SSH `22` only, no `80`/`443`/`8080`; `cloudflared` dials out. Needs Docker 28+.
```
sudo sh -c 'fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo "/swapfile none swap sw 0 0" >> /etc/fstab'   # optional, once
git clone https://github.com/16JoeTheCoder/elodev.git; cd elodev && git pull && cd infra/sandbox
cp -n .env.example .env; chmod 600 .env && nano .env
docker compose up -d --build
bash test_isolation.sh
```

## 4. Worker
```
npx pnpm@9.15.9 install
cd apps/cloud
npx wrangler d1 create elodev   # once; add its id to `wrangler.jsonc`
npx wrangler r2 bucket create elodev-packs
npx wrangler d1 execute elodev --remote --file src/schema.sql
for s in GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET SANDBOX_SHARED_SECRET CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD ADMIN_MCP_TOKEN PIN_ATTEMPT_PEPPER; do npx wrangler secret put $s; done
npx pnpm@9.15.9 --filter @elodev/web build
npx wrangler deploy
node ../../scripts/seed_root_pack.mjs --remote
```
`ADMIN_MCP_TOKEN`: 16+ characters.

A database created before v0.42.0 must run `npx wrangler d1 execute elodev --remote --file migrations/0001_v0.42.0.sql` once, before deploying the Worker (fresh databases need only `schema.sql`).

## 5. Desktop
Set Actions secrets `TAURI_SIGNING_PRIVATE_KEY` (back it up) and `..._PASSWORD`, then push tag `v0.42.0` to `16JoeTheCoder/elodev`.

## Known limits
- A submission can fake its own pass.
