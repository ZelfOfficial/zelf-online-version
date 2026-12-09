# Zelf Secur Enterprise — #210

Passwords and TOTP only. The extension encrypts entries for the active members with OpenPGP and signs them with the author's local key. The API stores ciphertext, a title, author verification key and revision. This module cannot accept wallet/seed types or plaintext secret fields.

## Authentication and delegation

Routes are registered under `/api/secur/organizations` after the existing session JWT and verified-owner hydrator. A claimed tag name is insufficient. Requests also require `X-Zelf-Ucan`, signed by the caller's local Ed25519 key, addressed to `SECUR_UCAN_AUDIENCE` (default `did:web:v4.zelf.world`). An invocation has at most 300 seconds left and binds method, path and canonical JSON body. Mutation digests have a unique Mongo key to reject replay. Cross-company, expired, forged, substituted-body and revoked chains are rejected.

Owner: settings, members, vault and corporate mail. Admin: members, vault and corporate mail, without modifying owner/admin authority. Member: vault read/write. Every delegation is constrained to this organization and its role's exact actions. The client creates 90-day grants, bounded by its parent's expiry. Renew by issuing a fresh grant; existing children of an old grant must be reissued as well. Revocation updates the target and descendants, excludes their keys from subsequent encryption and starts revocation of linked Stalwart mailboxes. A remote failure leaves `revocation-pending` for an explicit retry; the API never claims that mailbox access is gone before Stalwart confirms it.

The chosen library `@ucans/ucans@0.12.0` implements UCAN **0.8.1**. This is a version-pinned interoperability boundary, not a claim of UCAN 1.0 compatibility. Extension `decentralized-permissions.ts` separately demonstrates root-signed 5-minute checkpoints and revocation checks for client-only consumers. It is a tested prototype, not a deployed decentralized corporate directory. An offline client cannot learn an immediate revocation, and no system can revoke plaintext already copied by an authorized recipient.

## Routes

| Method/path below organizations | Function |
| --- | --- |
| GET / | Discover caller's organizations and current grant |
| POST / | Create organization, prove root-key ownership |
| GET /:org | Members and recent audit trail |
| POST /:org/members | Grant or renew a member |
| POST /:org/revoke | Revoke target and descendant grants |
| GET, POST /:org/vault | List / create or replace encrypted entries |
| DELETE /:org/vault/:entry | Delete owned-organization entry |
| POST /:org/settings | Owner selects active admin successor and inactivity period |
| POST /:org/check-in | Owner renews liveness and cancels pending recovery |
| POST /:org/recover | Successor requests/completes delayed recovery |
| GET, POST /:org/mailboxes | List / provision account on server-mapped domain |
| POST /:org/mailboxes/:mailbox/revoke | Revoke and retry pending remote revocation |

Updates require the entry's last revision; a stale re-encryption cannot overwrite a newer password. Newly added members receive existing entries only after a current authorized client decrypts and re-encrypts them. The UI includes retry for unfinished sharing. Keep encrypted local key backups; a password reset cannot recover a lost private key.

## Recovery

The owner chooses 30/60/90/180/365 inactive days and an active admin successor. After inactivity, the successor proves their own key even if the owner's delegation has expired. A further seven-day waiting period lets the owner cancel by checking in. Final recovery changes root/owner and revokes old members in one MongoDB transaction, rechecking organization revision and successor's active identity. Mongo must be a replica set (single-node replica set is sufficient for isolated tests). Recovery restores management authority; it does not recover an unbacked-up successor private key or rotate third-party passwords automatically.

## Deploy and test

Follow `deploy/zmail/README.md` for new Stalwart installation and index creation. Build the extension and deploy this API together. Do not announce production availability until QA has verified verified-owner session renewal, two separate devices/users, grant/expiry/revocation, key backup restoration and delayed recovery.

`node --test --test-concurrency=1 tests/integration/secur.node.test.cjs tests/integration/zelf-key-import.node.test.cjs`

Tests use actual Mongo replica-set processes, real UCAN/OpenPGP and Koa routes. Test JWTs represent the existing hydrated-owner contract; these tests do not perform a live biometric provider session. Corporate mail is separately exercised against real Stalwart by `tests/integration/zmail-stalwart.node.test.cjs` and the extension's `scripts/zmail/check-stalwart.mjs`.
