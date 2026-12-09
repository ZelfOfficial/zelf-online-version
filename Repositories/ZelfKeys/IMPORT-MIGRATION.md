# Password import overflow — extension #209

`POST /api/zelf-keys/store/passwords` accepts the existing biometric ownership flow plus `migration: true`, `importId` (16–100 URL-safe characters) and a stable `clientId` for each item. The extension batches at 100 entries and takes a fresh face sample per batch; replay protection remains enabled.

All imported records use private MongoDB `ZelfKeyImports`, including currently accessible records. The encrypted ZelfProof is excluded from default model selection. Import/list responses contain metadata and an ID, never a proof, QR or public-storage URL. Existing non-migration storage behavior remains unchanged. Owner + batch + row IDs make retries idempotent; omitted result acknowledgements are failures, not fabricated successes.

The actual plan plus purchased slots determines available capacity. Existing passwords take slots first; remaining slots select imports in stable creation order. On a five-password plan with no existing records, importing eight leaves five accessible and three locked. Upgrading unlocks existing stored overflow without reimport; downgrading locks it again. `getProof` checks ownership and current plan on every request. The extension revalidates imported proofs even if cached and routes locked entries to upgrade.

Editing imports stays private and preserves their slot. Delete and master-password rotation include private records; rotation checks the previous proof and uses conditional rollback. An already decrypted/exported password cannot be taken back after a downgrade.

Create indexes with `node deploy/zmail/create-indexes.cjs` before traffic. Back up this collection with the rest of Mongo. Rollback to an older API leaves imports stored but inaccessible until this feature is restored; do not delete the collection during rollback.

QA must exercise a real face-verified import of more than 100 entries, cancel/retry between batches, upgrade/downgrade, edit/delete and master-password rotation. Automated tests cover database ownership, quota transitions, retries and proof withholding, plus client batching and cache authorization; they do not call the paid biometric provider.
