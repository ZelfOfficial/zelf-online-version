const crypto = require("crypto");
const config = require("../../../Core/config");
const FaceReplayDigest = require("../models/face-replay-digest.model");

const retentionMs = () => (config.faceSecurity?.replay?.retentionDays || 7) * 24 * 60 * 60 * 1000;

/**
 * A password import is sent in several bulk batches, and a 2FA import in one store-zotp per
 * account. The server needs the face image to encrypt every row, so the clients send the same
 * capture with each request of that import (zelf-extension#209, #169).
 * Only for these actions, a capture already used is accepted again when the request carries the
 * same `importId` it was first used with, within the import window. Any other action, another
 * import or a later request is still a replay.
 */
const IMPORT_BATCH_ACTIONS = new Set(["store-passwords-bulk", "store-zotp"]);
const IMPORT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

const importWindowMs = () => (config.faceSecurity?.replay?.importWindowMinutes || 15) * 60 * 1000;

const normalizeImportId = (action, importId) => {
    if (!IMPORT_BATCH_ACTIONS.has(action) || typeof importId !== "string") return null;
    const trimmed = importId.trim();
    return IMPORT_ID_PATTERN.test(trimmed) ? trimmed : null;
};

const isSameImportBatch = (existing, importId, now = Date.now()) => {
    if (!importId || !existing?.importId || existing.importId !== importId) return false;
    const firstUse = new Date(existing.createdAt || 0).getTime();
    return Number.isFinite(firstUse) && firstUse > 0 && now - firstUse <= importWindowMs();
};

const normalizeFaceForDigest = (faceBase64) => {
    if (faceBase64 == null) return "";
    const trimmed = String(faceBase64).trim();
    const marker = "base64,";
    const idx = trimmed.indexOf(marker);
    const raw = idx !== -1 && trimmed.slice(0, 5).toLowerCase() === "data:" ? trimmed.slice(idx + marker.length) : trimmed;
    return raw.replace(/\s+/g, "");
};

const digestFace = (faceBase64) =>
    crypto.createHash("sha256").update(normalizeFaceForDigest(faceBase64)).digest("hex");

const checkNotReplay = async ({ faceBase64, identifier, action, importId }) => {
    if (!config.faceSecurity?.replay?.enabled) return;

    const digest = digestFace(faceBase64);
    const existing = await FaceReplayDigest.findOne({ digest, identifier, action }).lean();
    if (existing && isSameImportBatch(existing, normalizeImportId(action, importId))) return;
    if (existing) {
        const error = new Error("409:face_replay_detected");
        error.status = 409;
        error.clientCode = "face_replay_detected";
        error.clientMessage =
            "This face capture was already used for this action. Take a new photo, request a fresh nonce from POST /api/face/nonce, and try again.";
        throw error;
    }
};

const recordReplay = async ({ faceBase64, identifier, action, importId }) => {
    if (!config.faceSecurity?.replay?.enabled) return;

    const digest = digestFace(faceBase64);
    const expiresAt = new Date(Date.now() + retentionMs());
    const batchImportId = normalizeImportId(action, importId);

    try {
        await FaceReplayDigest.create({ digest, identifier, action, expiresAt, ...(batchImportId ? { importId: batchImportId } : {}) });
    } catch (err) {
        if (err?.code === 11000) {
            return;
        }
        throw err;
    }
};

module.exports = {
    IMPORT_BATCH_ACTIONS,
    digestFace,
    isSameImportBatch,
    normalizeImportId,
    checkNotReplay,
    recordReplay,
    normalizeFaceForDigest,
};
