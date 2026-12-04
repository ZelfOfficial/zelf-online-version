# Mobile stability release — backend handoff to Jim

Android candidate: 3.19.87 (234). iOS candidate: 2.20.71 (100).

## Verifik: AND-1 / IOS-1

The native clients no longer contain the provider bearer token. They call:

`POST /api/vault-legacy/face/compare`

Authentication is the existing vault-legacy JWT, obtained from `/api/vault-legacy/sessions`. General API tokens and anonymous requests are rejected. The request contains one base64 JPEG/PNG in `gallery` and one in `probe`, with at most 512 KiB of base64 per image. Existing client options are accepted but the server fixes `cropFace=false`, `expensesGroup=inheritance_validation` and `search_mode=FAST`.

Successful response: `{"data":{"result":{"score":0.95}}}`. Provider metadata and biometric images are not returned or stored. No provider credential is returned to a client.

Configure a new dedicated `VERIFIK_FACE_COMPARE_TOKEN` in the server environment. Deploy this route before enabling a client flow that needs it. Verify a real QA image pair and failure paths, then revoke the provider token formerly shipped in the mobile apps. Do not copy that exposed token into a new app or describe removal from source as revocation.

The endpoint uses atomic Mongo counters shared across API workers: 6 calls/identity/minute, 12/IP/minute, 60/IP/day and 1,000 total/day. It fails closed when Mongo or the provider is unavailable. Confirm that the existing `VaultLegacyRelayUsage` unique `key` and TTL indexes exist in production. No database wipe or backfill is required.

Error codes: `FACE_COMPARE_INVALID_REQUEST` / `FACE_COMPARE_INVALID_IMAGE` (400), `FACE_COMPARE_RATE_LIMITED` (429), `FACE_COMPARE_PROVIDER_FAILED` (502), `FACE_COMPARE_UNAVAILABLE` (503). JWT errors remain 401. Never log request bodies, images, provider tokens or provider error bodies.

Verification commands (Node 24):

```
node --test tests/unit/mobile-inheritance-auth.node.test.cjs
NODE_ENV=test node --test tests/integration/mobile-inheritance-auth.node.test.cjs
```

The integration suite starts a real isolated MongoDB process and mounts the actual Koa routes; it checks JWT isolation, validation, unavailable-provider behavior and concurrent rate limits. It does not call the paid provider or production database. A successful real provider comparison remains a deployment/QA check.

## Lit: AND-2 / IOS-2

The mobile bridge used `nagaDev` and Chronicle Yellowstone. Lit announced the retirement of Naga on 1 April 2026; the Yellowstone RPC no longer resolves. Official notice: https://spark.litprotocol.com/naga-network-sunset/ .

The user authorized the recommended temporary block of new inheritance creation and claiming while migration is coordinated. The candidates remove `LIT_AUTH_PRIVATE_KEY` from Android BuildConfig / iOS Info.plist and stop injecting it into the bridge. The compiled bridge does not import the retired Lit SDK. The native UI and bridge refuse creation, encryption, decryption and execution before network or signing side effects. Existing local records are not deleted. Vault reads, owner heartbeat and lawyer management routes remain present.

This is containment, not a completed provider migration. Do not re-enable operations by merely flipping the native guard: the disabled bridge methods must also be replaced and integration-tested.

Jim needs to:

1. Inventory the old Lit authentication wallet, payment delegation and any other permissions; rotate/revoke its authority using the applicable provider/chain controls. Removing an EVM private key from source does not revoke it.
2. Select and configure the supported encryption/authorization service. Keep any service-wide signing key on the server and scope grants to a verified beneficiary, vault and short expiration.
3. Determine whether existing Naga ciphertexts can still be recovered/migrated. Preserve manifests, share CIDs, ciphertexts and registry metadata. Do not overwrite old records or promise recovery before proving it with a QA vault.
4. Validate new creation, existing-vault retrieval, beneficiary authorization, expiry, cancellation and claiming end to end before re-enabling these operations.

## Remaining rotations from cards marked Done

AND-3 removed `ZELF_LEGACY_CLIENT_SECRET` from Android; IOS-3 removed `API_KEY_ZELF` from Info.plist. The project cards still list backend rotation as pending. Inventory actual consumers first, rotate the relevant credentials without disrupting unrelated services, and record completion. Do not substitute `CONNECTION_KEY` or rotate all session secrets indiscriminately.

## Release order

1. Backend owner reviews/deploys the face proxy, configures the new credential and verifies its live behavior.
2. QA validates Android/iOS candidates, including wallet creation/recovery, password/PIN/2FA, sends after background process death, referrals, notifications and the temporary inheritance notice. Version 234 includes the SDK/send fix from Android PR #717.
3. Production release follows QA acceptance. The mobile containment can remain enabled while Lit migration proceeds; it must not be presented as a working inheritance release.
