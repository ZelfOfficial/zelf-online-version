const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const FaceReplay = require("../../Repositories/Face/modules/face-replay.module");
const FaceReplayDigest = require("../../Repositories/Face/models/face-replay-digest.model");
const { pickWhitelistedBody } = require("../../Repositories/Face/modules/face-body-whitelist.module");

// zelf-extension#209: a password import goes in several store-passwords-bulk batches that all
// carry the same face capture. Only those batches, with the same importId, may reuse it.

let memoryServer;

beforeAll(async () => {
    memoryServer = await MongoMemoryServer.create();
    await mongoose.connect(memoryServer.getUri());
    // The unique digest+identifier+action index exists in production; build it before the tests.
    await FaceReplayDigest.init();
});

afterAll(async () => {
    await mongoose.disconnect();
    if (memoryServer) await memoryServer.stop();
});

beforeEach(async () => {
    await FaceReplayDigest.deleteMany({});
});

const face = "aGVsbG8=";
const identifier = "alice@zelf";
const action = "store-passwords-bulk";
const importId = "imp_0123456789abcdef";

describe("face replay across batches of one password import", () => {
    it("accepts the same capture again for the same importId", async () => {
        await FaceReplay.recordReplay({ faceBase64: face, identifier, action, importId });

        await expect(FaceReplay.checkNotReplay({ faceBase64: face, identifier, action, importId })).resolves.toBeUndefined();
    });

    it("keeps the first importId when later batches record the same capture", async () => {
        await FaceReplay.recordReplay({ faceBase64: face, identifier, action, importId });
        await FaceReplay.recordReplay({ faceBase64: face, identifier, action, importId });

        const rows = await FaceReplayDigest.find({ identifier, action }).lean();
        expect(rows).toHaveLength(1);
        expect(rows[0].importId).toBe(importId);
    });

    it("rejects the capture for another import", async () => {
        await FaceReplay.recordReplay({ faceBase64: face, identifier, action, importId });

        await expect(
            FaceReplay.checkNotReplay({ faceBase64: face, identifier, action, importId: "imp_another_import_01" })
        ).rejects.toMatchObject({ clientCode: "face_replay_detected" });
    });

    it("rejects the capture without an importId", async () => {
        await FaceReplay.recordReplay({ faceBase64: face, identifier, action, importId });

        await expect(FaceReplay.checkNotReplay({ faceBase64: face, identifier, action })).rejects.toMatchObject({
            clientCode: "face_replay_detected",
        });
    });

    it("rejects the capture once the import window has passed", async () => {
        await FaceReplay.recordReplay({ faceBase64: face, identifier, action, importId });
        const old = new Date(Date.now() - 16 * 60 * 1000);
        await FaceReplayDigest.collection.updateMany({ identifier, action }, { $set: { createdAt: old } });

        await expect(FaceReplay.checkNotReplay({ faceBase64: face, identifier, action, importId })).rejects.toMatchObject({
            clientCode: "face_replay_detected",
        });
    });

    it("rejects a capture first used without an importId", async () => {
        await FaceReplay.recordReplay({ faceBase64: face, identifier, action });

        await expect(FaceReplay.checkNotReplay({ faceBase64: face, identifier, action, importId })).rejects.toMatchObject({
            clientCode: "face_replay_detected",
        });
    });

    it("ignores importId on other actions", async () => {
        await FaceReplay.recordReplay({ faceBase64: face, identifier, action: "decrypt", importId });

        const row = await FaceReplayDigest.findOne({ identifier, action: "decrypt" }).lean();
        expect(row.importId).toBeUndefined();
        await expect(
            FaceReplay.checkNotReplay({ faceBase64: face, identifier, action: "decrypt", importId })
        ).rejects.toMatchObject({ clientCode: "face_replay_detected" });
    });

    it("ignores a malformed importId", () => {
        expect(FaceReplay.normalizeImportId(action, "short")).toBeNull();
        expect(FaceReplay.normalizeImportId(action, "has spaces in it")).toBeNull();
        expect(FaceReplay.normalizeImportId(action, importId)).toBe(importId);
    });
});

describe("face body whitelist for password imports", () => {
    it("lists importId and allowPlanOverflow for bulk password stores", () => {
        const config = require("../../Core/config");
        const previous = { ...config.faceSecurity.bodyWhitelist };
        config.faceSecurity.bodyWhitelist.enabled = true;
        config.faceSecurity.bodyWhitelist.strict = true;
        try {
            const { body, rejected } = pickWhitelistedBody(
                { faceBase64: face, passwords: [{}], importId, allowPlanOverflow: true },
                action
            );
            expect(rejected).toEqual([]);
            expect(body.importId).toBe(importId);
            expect(body.allowPlanOverflow).toBe(true);
        } finally {
            Object.assign(config.faceSecurity.bodyWhitelist, previous);
        }
    });
});
