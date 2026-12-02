---
name: backend-agent-runbook
description: Run, configure, and verify the Zelf backend API. Use when working on backend setup, local execution, tests, Mongo requirements, route verification, or docs-related backend workflows.
---

# Backend Agent Runbook

Use this skill for practical backend operations in `zelf`.

## Quick start

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env` and provide at least `MONGODB_URI`, secrets, and any service keys needed for your area.
3. Start MongoDB locally.
4. Start the API with `npm start`.

## Port guidance

- `Core/config.js` falls back to `3000`.
- `.env.example` sets `PORT=3003`.
- Several older tests still default to `3000` or `3050`.
- Prefer an explicit `PORT` whenever you run the API or tests so the server and test client agree.

Recommended default local workflow:

```bash
PORT=3003 npm start
```

For a test file that expects another port, export that same `PORT` before starting the server and running the test.

## Core commands

- Dev server: `npm start`
- Unit tests: `npm run test:unit`
- Integration tests: `npm run test:integration`
- End-to-end tests: `npm run test:e2e`
- Focused integration checks: `npm run test:lease`, `npm run test:search-tag`, `npm run test:authentication`
- Ops scripts: `npm run audit:ipfs-pay-balances`, `npm run deploy:checkout-avax`

## Test requirements

- Use Node `24` and local MongoDB, following `tests/README.md`.
- The backend follows a strict no-mocking policy.
- Integration tests hit a live server, usually create a session via `/api/sessions`, then call protected routes with `Authorization: Bearer <token>` and `Origin: https://test.example.com`.
- The dedicated test database is `zelf_testing`.

## By area

### General API work

- `server.js` controls startup order, JWT handling, and protected vs unprotected route mounting.
- Route registration lives in `Routes/unprotected-repositories.js` and `Routes/protected-repositories.js`.
- Wallet RPC proxy (`Repositories/RPC/`) is mounted with the protected routes. `POST /api/protected/rpc/:chainKey` and `POST /api/rpc/:chainKey` require a session JWT. An authenticated request with no Origin is allowed when an Origin allowlist is set; a present Origin that is not on the list is rejected. Bitcoin Blockbook and Stellar Horizon prefixes are under `/api/protected/rpc/btc/` and `/api/protected/rpc/stellar/`. Paid upstreams are env URLs (`EXTENSION_*`, see `.env.example`). `server.js` sets `app.maxIpsCount = 1` so per-IP limits use the proxy-appended address. Published native builds can use an off-by-default lane on `POST /api/rpc/{ethereum,avalanche,polygon,bsc}` (`RPC_ALLOW_SESSIONLESS_APPS`, optional `RPC_SESSIONLESS_SUNSET`, plus `RPC_SESSIONLESS_PER_IP_PER_MINUTE`, `RPC_SESSIONLESS_PER_IP_PER_HOUR`, `RPC_SESSIONLESS_GLOBAL_PER_MINUTE`, `RPC_SESSIONLESS_GETLOGS_MAX_BLOCKS`). Focused check: `npm run test:rpc-proxy`.
- ZNS token USD price is `TOKEN_PRICE_USD` (default `0.05`). `REWARD_PRICE` is honored only when `TOKEN_PRICE_USD` is unset. `GET /api/presale/info` returns the current price.
- `POST /api/rewards/first-transaction` pays a fixed `REWARDS_FIRST_TRANSACTION_AMOUNT` (default 20 ZNS). `REWARDS_FIRST_TRANSACTION_ENABLED` defaults on: unset or blank pays; only an explicit false (`false`, `0`, or `no`) returns HTTP 200 with `reward.amount` 0 and no payout or stored claim. `POST /api/rewards/social` pays Discord, Telegram, and X (Twitter) once each at `REWARDS_SOCIAL_TASK_AMOUNT` (default 20 ZNS) only when `REWARDS_SOCIAL_TASKS_ENABLED` is an explicit true (`true`, `1`, or `yes`). Unset or any other value stays off: HTTP 200, `reward.amount` 0, `enabled: false`, `status: COMING_SOON`, no payout, and the task is not marked claimed.

### Tags, search, and lease flows

- Check `Repositories/Tags/` plus related integration tests under `tests/integration/`.
- Use `config/0012589021.json` when a biometric payload is required in tests.

### ZelfID (online, ZelfEncrypt v4)

- `/api/zelf-ids` is owned by `Repositories/ZelfID/` (not a Tags alias). Public host is `https://v4.zelf.world` (for example `GET https://v4.zelf.world/api/zelf-ids/search`).
- Online encrypt/decrypt/preview go to `ZELF_PROOF_V4_URL` (default `https://v4.zelf.world`) + `ZELF_PROOF_V4_PATH_PREFIX` (default `/zelf-v4`).
- `/api/tags` stays on `ZELF_PROOF_URL` + `/zelf` (ZelfEncrypt 3.1.6 on `https://v4.zelf.world`). Tags offline lease stays `POST /api/tags/lease-offline`. Zelf ID offline lease is `POST /api/zelf-ids/lease-offline` (v4 `previewHumanAuthn`).
- Raw encrypt/decrypt/preview: `/api/zelf-proof` → 3.1.6 on v3; `/api/human-authn` → v4 on `https://v4.zelf.world` (`Repositories/HumanAuthn/`).
- Upgrade 3.1.6 → v4: `POST /api/human-authn/upgrade` (402) and `POST /api/jwt/human-authn/upgrade` (dev JWT). Upstream `https://v4.zelf.world/zelf-v4/upgrade`. Focused check: `npm run test:encrypt-compat`.
- Development-only JWT mirrors (no ZNS payment): `/api/jwt/zelf-proof` and `/api/jwt/human-authn`. Gated on `config.env === "development"`. Focused check: `npm run test:jwt-dev`. Never enable on `v4.zelf.world`.
- v4 Face Certificates: `https://v4.zelf.world` has Face PKI (`pki_private_key`) only. Proofs stay unsigned so Android/iOS can encrypt/decrypt offline. Do not embed `ISSUERS_PUBLIC_KEY` on ZNS or Zelf ID APKs. Koa: `/api/face-certificates` (402) and `/api/my-face-certificates` (JWT). Root cert: `GET /api/face-certificates/root-certificate`. Focused check: `npm run test:face-certificates`. 3.1.6 stays unsigned.
- Referral cap: `GET /api/zelf-ids/referral-availability` is public (unprotected registry, no JWT). It returns only `exists`, `limit`, `spotsRemaining`, and `acceptsNewReferrals`. The cap is the license `tags.referrals.limit` when that is a positive integer, otherwise `REFERRAL_REWARD_LIMIT`, otherwise 10. `Domain` keeps `tags.referrals` when it rebuilds the license. Signup, checkout, `GET /api/my-tags/referrals`, and `POST /api/my-tags/referrals/claim` use that same cap. Signup, checkout, and claim past the cap return `409` `REFERRAL_LIMIT_REACHED`. Recovery is not capped. Per-IP limit defaults to 30/minute (`429` `REFERRAL_LOOKUP_RATE_LIMITED`).
- Focused check: `npm run test:zelf-ids`.
- Zelf ID plan coupons (Premium / Unlimited percent-off): `npm run test:zelf-id-coupons`. Quote with `GET /api/zelf-ids/payment-options?coupon=`. A 100% coupon confirms on `POST /api/zelf-ids/payment-confirmation` with no `network`. Super-admins manage codes at `/api/zelf-ids/coupons`. Verified owners read `GET /api/zelf-ids/my-plan?zelfName=`.
- Plan caps for the signed-in Zelf ID (passwords, zOTP, monthly swaps, whether a new non-EVM chain may be activated) are `GET /api/zelf-keys/limits` and the same payload at `GET /api/zelf-ids/limits`. Chain status is `GET /api/zelf-ids/chains`. Activating a chain is `POST /api/zelf-ids/chains/activate` (the only route that blocks a new non-EVM chain on Free). Activate, `GET /api/zelf-ids/limits`, and `GET /api/zelf-ids/chains` require the face-verified session stamp (`verifiedTagName` inside `verifiedUntil`). A successful face check also returns `ownerGrant`; `POST /api/sessions` with that grant stamps the new session for the same window. Contract: `docs/api/owner-grant.md`. `POST /api/zelf-ids/sync-addresses` and offline lease with `sync: true` always store addresses derived from the owner's seed and record those non-EVM chains as already activated. A successful LI.FI execution is counted on `POST /api/lifi/execute-advanced-step-transaction`. `GET /api/lifi/quote` is a price lookup and is not counted. The quote `data` object is the step execute accepts unchanged. Integrator is `LIFI_INTEGRATOR` on both calls. There is no fee percentage in config; LI.FI applies the fee configured for that integrator, and the quote reports it on `estimate.feeCosts`.
- Cross-platform availability regression: `npm run test:tag-registration` (Node 24; read-only real provider failure, no API server/Mongo required).
- Historical referral capacity regression: `node --test tests/unit/referral-history-capacity.node.test.cjs` (Node 24; actual pure capacity module, no mocks/server/Mongo). `GET /api/my-tags/referrals` reports lifetime `countedFriends`, historical `archivedFriends`, and `spotsRemaining`; rewarded friends whose storage records disappeared continue occupying a slot.

### Secure password shares

- Feature root: `Repositories/PasswordShare/`. Contract: `Repositories/PasswordShare/CONTRACT.md`.
- `POST /api/password-shares`, `GET /api/password-shares`, and `DELETE /api/password-shares/:id` require a session JWT (protected registry). The owner is the verified session `verifiedTagName`. A session without that stamp gets `401` `ERR_ZELF_IDENTITY_REQUIRED`.
- `GET /api/password-shares/:id` and `POST /api/password-shares/:id/reveal` are public (unprotected registry). Metadata does not consume a view. Reveal decrements views and purges ciphertext at zero.
- The server stores ciphertext only. The AES-256-GCM key stays in the landing URL fragment (`config.landingUrl`, production `https://zelf.world`).
- Focused check: `PORT=3003 npm run test:password-shares`.

### zSend (encrypt to someone else)

- `Repositories/ZSend/` builds on Face Certificates: `/api/zsend` (directory lookup) and `/api/my-zsend` (publish, send, open). Both JWT, registered in `Routes/protected-repositories.js`.
- Purpose ids: `zsend:<tagName>` for files, `zmail:<tagName>` for messages. Read them from `GET /api/zsend/purpose-id`; do not hardcode the format.
- Certificate PEMs live in Mongo (`models/zsend-certificate.model.js`), not tag `publicData` — Pinata caps metadata at 9 keyvalues of 250 chars.
- Envelopes hold a Face-Certificate-wrapped content key plus AES-GCM-256 parameters and a ciphertext pointer. Never accept plaintext or a raw content key.
- Recipient authorization comes from the directory, not the JWT `tagName`: `POST /api/sessions` accepts any `tagName` unproven.
- Focused check: `PORT=3003 npm run test:zsend`. Client contract: `Repositories/ZSend/CLIENT.md`.

### Solidity / Hardhat

- Root Koa API does not install Hardhat. Use `contracts/` (`npm run contracts:install`, `npm run contracts:compile`).
- Avalanche ZelfKey NFT: `Avalanche/`.

### Push for received transfers (TxNotifications)

- Feature root: `Repositories/TxNotifications/` (device routes, models, chain adapters, OneSignal sender, watcher).
- Watcher: `npm run tx-watcher` (loop), `npm run tx-watcher -- --once --dry-run` (one cycle, no OneSignal call). Runs as its own pm2 app in fork mode, never inside the clustered API.
- OneSignal key is IP-allowlisted to production; local runs cannot send pushes. Use `--dry-run` and read `TxPushLogs`.
- Focused check: `TX_NOTIFICATIONS_TEST_MONGO_URI=mongodb://127.0.0.1:27017 npm run test:tx-notifications` (unit + one Mongo-backed suite; no API server needed).

### Vault Legacy (inheritance plans)

- Feature root: `Repositories/VaultLegacy/`.
- Demo mode env: `LEGACY_DEMO_MODE`, `LEGACY_DEMO_LAWYER_ADDRESS` (see `.env.example`). Do not enable on production.
- Heartbeat cron: `node Repositories/VaultLegacy/check-vaults.js`.
- Mobile demo contract: `Repositories/VaultLegacy/DEMO-MOBILE.md`.
- Session proof contract: `Repositories/VaultLegacy/SESSION-PROOF.md`. `VAULT_LEGACY_SESSION_PROOF` defaults to `legacy` (installation id still issues a 24-hour token and is logged). `required` demands the challenge signature. Proven relay calls must match the wallet's vault role. Caps: `VAULT_LEGACY_RELAY_DAILY_CAP` (20 per wallet or legacy identifier per UTC day), `VAULT_LEGACY_RELAY_IP_DAILY_CAP` (200). Proven TTL: `VAULT_LEGACY_PROVEN_SESSION_TTL_SECONDS` (3600).

### Docs work

- Public API docs belong in `zelf-documentation/docs/api/`.
- Public examples use `https://v4.zelf.world` for Tags, v3.6 surfaces, and Zelf ID (`/api/zelf-ids`). Do not use localhost in published docs.

## Maintenance

- When commands, ports, or environment expectations change, update this file and mirror durable high-signal facts in `AGENTS.md`.
