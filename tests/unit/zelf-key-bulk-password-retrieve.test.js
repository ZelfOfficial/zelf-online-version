jest.mock("../../Repositories/Tags/modules/tags-parts.module", () => ({
    decryptParams: jest.fn(),
    decryptPasswordParams: jest.fn(),
    getFullTagName: jest.fn((tagName, domain) => `${tagName}.${domain || "zelf"}`),
}));

jest.mock("../../Repositories/Tags/modules/tags.module", () => ({
    decryptTag: jest.fn(),
}));

jest.mock("../../Repositories/ZelfProof/modules/zelf-proof.module", () => ({
    encrypt: jest.fn(),
    decrypt: jest.fn(),
    preview: jest.fn(),
    previewWithLegacyFallback: jest.fn(),
    passwordLayerRequiresPassword: jest.fn((layer) => {
        if (layer === "WithPassword") return true;
        if (layer === "WithoutPassword") return false;
        return undefined;
    }),
    ZELFPROOF_CLIENT_ERROR_STATUS: {
        ERR_INVALID_PASSWORD: 401,
        ERR_PASSWORD_REQUIRED: 409,
        ERR_VERIFICATION_FAILED: 422,
    },
}));

jest.mock("../../Repositories/Tags/modules/qr-zelfproof-extractor.module", () => ({
    generateQRFromZelfProof: jest.fn(),
    extractZelfProofFromQR: jest.fn(),
}));

jest.mock("../../Repositories/ZelfKeys/modules/zelf-key-ipfs.module", () => ({
    saveZelfKey: jest.fn(),
}));

jest.mock("../../Core/ipfs", () => ({
    pinFile: jest.fn(),
    filter: jest.fn(),
    deleteFiles: jest.fn(),
    getFileById: jest.fn(),
}));

jest.mock("../../Repositories/ZelfID/modules/zelf-id-monthly-access.module", () => ({
    runMonthlyAccess: jest.fn(async (ctx, trigger, producer) => {
        ctx.body = { data: await producer() };
    }),
}));

jest.mock("../../Repositories/PGP/modules/pgp-keys.module", () => ({
    encryptToPublicKey: jest.fn(),
}));

jest.mock("../../Repositories/ZelfKeys/modules/zelf-key-plan-limits.module", () => {
    const actual = jest.requireActual("../../Repositories/ZelfKeys/modules/zelf-key-plan-limits.module");
    return {
        ...actual,
        withPasswordViewLocks: jest.fn(async (items) => items.map((item) => ({ ...item, planLocked: false }))),
    };
});

jest.mock("../../Repositories/Face/modules/face-replay.module", () => ({
    checkNotReplay: jest.fn(),
    recordReplay: jest.fn(),
}));

jest.mock("../../Repositories/Face/modules/face-attempt-limiter.module", () => ({
    assertFaceAttemptAllowed: jest.fn(async () => ({ failureCount: 0, powRequired: false })),
    recordFailedAttempt: jest.fn(),
    recordSuccessfulAttempt: jest.fn(),
}));

const TagsPartsModule = require("../../Repositories/Tags/modules/tags-parts.module");
const ZelfProofModule = require("../../Repositories/ZelfProof/modules/zelf-proof.module");
const PGPKeyModule = require("../../Repositories/PGP/modules/pgp-keys.module");
const PlanLimits = require("../../Repositories/ZelfKeys/modules/zelf-key-plan-limits.module");
const IPFS = require("../../Core/ipfs");
const FaceReplay = require("../../Repositories/Face/modules/face-replay.module");
const FaceAttemptLimiter = require("../../Repositories/Face/modules/face-attempt-limiter.module");
const FaceMiddleware = require("../../Repositories/Face/middlewares/face.middleware");
const Middleware = require("../../Repositories/ZelfKeys/middlewares/zelf-key.middleware");
const Controller = require("../../Repositories/ZelfKeys/controllers/zelf-key.controller");
const ZelfKeyModule = require("../../Repositories/ZelfKeys/modules/zelf-key.module");

const authToken = { tagName: "alice", identifier: "alice", domain: "zelf" };

const passwordKey = (proof) => ({
    metadata: { password: `secret-${proof}`, username: `${proof}@example.com` },
    publicData: { type: "password", protection: "face", website: `${proof}.com` },
});

const mockPasswordRecords = () => {
    PGPKeyModule.encryptToPublicKey.mockImplementation(async (metadata, publicKey) => ({
        encryptedMessage: `sealed-for:${publicKey}:${Object.keys(metadata).sort().join(",")}`,
    }));
    TagsPartsModule.decryptParams.mockResolvedValue({ face: "decrypted-face", password: undefined });
    ZelfProofModule.preview.mockResolvedValue({
        publicData: { protection: "face", type: "password", v: "4" },
        passwordLayer: "WithoutPassword",
    });
    ZelfProofModule.previewWithLegacyFallback.mockResolvedValue({
        publicData: { protection: "face", type: "password" },
        passwordLayer: "WithoutPassword",
    });
    ZelfProofModule.decrypt.mockImplementation(async ({ zelfProof }) => passwordKey(zelfProof));
};

describe("ZelfKeys bulk password retrieve middleware", () => {
    const validate = async (body) => {
        const ctx = { request: { body } };
        let nextCalled = false;
        await Middleware.retrievePasswordsValidation(ctx, async () => {
            nextCalled = true;
        });
        return { ctx, nextCalled };
    };

    it("accepts one face, the client key and several proofs", async () => {
        const { ctx, nextCalled } = await validate({
            faceBase64: "face",
            clientPublicKey: "client-key",
            items: [{ zelfProof: "a", v: "4", id: "row-a" }, { zelfProof: "b" }],
        });

        expect(nextCalled).toBe(true);
        expect(ctx.status).toBeUndefined();
    });

    it("requires the client key, so passwords never travel in clear", async () => {
        const { ctx, nextCalled } = await validate({ faceBase64: "face", items: [{ zelfProof: "a" }] });

        expect(nextCalled).toBe(false);
        expect(ctx.status).toBe(409);
    });

    it("rejects an empty list, a proof-less item, more than the maximum and a missing face", async () => {
        const bodies = [
            { faceBase64: "face", clientPublicKey: "k", items: [] },
            { faceBase64: "face", clientPublicKey: "k", items: [{ v: "4" }] },
            {
                faceBase64: "face",
                clientPublicKey: "k",
                items: Array.from({ length: Middleware.BULK_PASSWORD_RETRIEVE_MAX + 1 }, (_, i) => ({ zelfProof: `p${i}` })),
            },
            { clientPublicKey: "k", items: [{ zelfProof: "a" }] },
        ];
        for (const body of bodies) {
            const { ctx, nextCalled } = await validate(body);
            expect(nextCalled).toBe(false);
            expect(ctx.status).toBe(409);
        }
    });
});

describe("ZelfKeys bulk password retrieve module", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(console, "error").mockImplementation(() => {});
        jest.spyOn(console, "warn").mockImplementation(() => {});
        mockPasswordRecords();
    });

    afterEach(() => {
        console.error.mockRestore();
        console.warn.mockRestore();
    });

    it("opens every password with the same face and returns each one encrypted to the client key", async () => {
        const result = await ZelfKeyModule.retrievePasswordsBulk(
            {
                faceBase64: "face",
                clientPublicKey: "client-key",
                items: [{ zelfProof: "github", v: "4" }, { zelfProof: "gmail", v: "4" }, { zelfProof: "bank" }],
            },
            authToken
        );

        expect(result).toMatchObject({ total: 3, successCount: 3, failedCount: 0, failed: [], maxBatchSize: 50 });
        expect(result.success.map((entry) => [entry.index, entry.pgp.encryptedMessage])).toEqual([
            [0, "sealed-for:client-key:password,username"],
            [1, "sealed-for:client-key:password,username"],
            [2, "sealed-for:client-key:password,username"],
        ]);
        expect(JSON.stringify(result)).not.toContain("secret-");
        expect(ZelfProofModule.decrypt).toHaveBeenCalledTimes(3);
        for (const [call] of ZelfProofModule.decrypt.mock.calls) {
            expect(call.faceBase64).toBe("decrypted-face");
        }
        expect(PGPKeyModule.encryptToPublicKey).toHaveBeenCalledTimes(3);
        expect(IPFS.filter).not.toHaveBeenCalled();
    });

    it("encrypts each password so only the client's private key opens it", async () => {
        const openpgp = require("openpgp");
        const realPgp = jest.requireActual("../../Repositories/PGP/modules/pgp-keys.module");
        PGPKeyModule.encryptToPublicKey.mockImplementation(realPgp.encryptToPublicKey);
        const { publicKey, privateKey } = await openpgp.generateKey({
            type: "ecc",
            curve: "curve25519",
            userIDs: [{ name: "export" }],
            format: "armored",
        });

        const result = await ZelfKeyModule.retrievePasswordsBulk(
            { faceBase64: "face", clientPublicKey: publicKey, items: [{ zelfProof: "github" }, { zelfProof: "gmail" }] },
            authToken
        );

        const opened = [];
        for (const entry of result.success) {
            const message = await openpgp.readMessage({ armoredMessage: entry.pgp.encryptedMessage });
            const { data } = await openpgp.decrypt({ message, decryptionKeys: await openpgp.readPrivateKey({ armoredKey: privateKey }) });
            opened.push(JSON.parse(data).password);
            expect(entry.metadata).toEqual({});
        }
        expect(opened).toEqual(["secret-github", "secret-gmail"]);
    });

    it("refuses to run without the client key", async () => {
        await expect(
            ZelfKeyModule.retrievePasswordsBulk({ faceBase64: "face", items: [{ zelfProof: "github" }] }, authToken)
        ).rejects.toThrow(/missing_client_public_key/);
        expect(ZelfProofModule.decrypt).not.toHaveBeenCalled();
    });

    it("reports the passwords that failed and returns the rest", async () => {
        ZelfProofModule.decrypt.mockImplementation(async ({ zelfProof }) => {
            if (zelfProof === "gmail") throw new Error("upstream down");
            return passwordKey(zelfProof);
        });

        const result = await ZelfKeyModule.retrievePasswordsBulk(
            { faceBase64: "face", clientPublicKey: "k", items: [{ zelfProof: "github" }, { zelfProof: "gmail" }, { zelfProof: "bank" }] },
            authToken
        );

        expect(result.success.map((entry) => entry.index)).toEqual([0, 2]);
        expect(result.failed).toEqual([expect.objectContaining({ index: 1, message: "upstream down" })]);
    });

    it("refuses records that are not passwords", async () => {
        ZelfProofModule.decrypt.mockImplementation(async ({ zelfProof }) => {
            if (zelfProof === "note") return { metadata: { text: "x" }, publicData: { type: "notes", protection: "face" } };
            if (zelfProof === "otp") return { metadata: { setupKey: "SECRET" }, publicData: { type: "zotp", protection: "face" } };
            return passwordKey(zelfProof);
        });

        const result = await ZelfKeyModule.retrievePasswordsBulk(
            { faceBase64: "face", clientPublicKey: "k", items: [{ zelfProof: "github" }, { zelfProof: "note" }, { zelfProof: "otp" }] },
            authToken
        );

        expect(result.success.map((entry) => entry.index)).toEqual([0]);
        expect(result.failed).toEqual([
            expect.objectContaining({ index: 1, message: "not_a_password" }),
            expect.objectContaining({ index: 2, message: "not_a_password" }),
        ]);
        expect(JSON.stringify(result)).not.toContain("SECRET");
    });

    it("applies the plan lock to rows sent with their id, with one list call", async () => {
        IPFS.filter.mockImplementation(async (key, value) =>
            value === "alice.zelf_password"
                ? [
                      { id: "row-open", cid: "cid-open", publicData: { keyOwner: "alice.zelf", type: "password" } },
                      { id: "row-locked", cid: "cid-locked", publicData: { keyOwner: "alice.zelf", type: "password" } },
                  ]
                : []
        );
        PlanLimits.withPasswordViewLocks.mockImplementationOnce(async (items) =>
            items.map((item) => ({
                ...item,
                planLocked: item.id === "row-locked",
                ...(item.id === "row-locked"
                    ? { planLock: { kind: "password", count: 2, limit: 1, plan: "free", tokenCost: 0, extraSlots: 0 } }
                    : {}),
            }))
        );

        const result = await ZelfKeyModule.retrievePasswordsBulk(
            {
                faceBase64: "face",
                clientPublicKey: "k",
                items: [
                    { zelfProof: "github", id: "row-open" },
                    { zelfProof: "gmail", id: "row-locked" },
                    { zelfProof: "bank" },
                ],
            },
            authToken
        );

        expect(result.success.map((entry) => entry.index)).toEqual([0, 2]);
        expect(result.failed).toEqual([expect.objectContaining({ index: 1, code: "ERR_PLAN_ITEM_LOCKED", limit: 1 })]);
        expect(PlanLimits.withPasswordViewLocks).toHaveBeenCalledTimes(1);
        expect(ZelfProofModule.decrypt).toHaveBeenCalledTimes(2);
    });

    it("asks for the password only on face + password records", async () => {
        ZelfProofModule.preview.mockImplementation(async ({ zelfProof }) => ({
            publicData: { protection: zelfProof === "bank" ? "face_password" : "face", type: "password", v: "4" },
            passwordLayer: zelfProof === "bank" ? "WithPassword" : "WithoutPassword",
        }));

        const result = await ZelfKeyModule.retrievePasswordsBulk(
            { faceBase64: "face", clientPublicKey: "k", items: [{ zelfProof: "github", v: "4" }, { zelfProof: "bank", v: "4" }] },
            authToken
        );

        expect(result.success.map((entry) => entry.index)).toEqual([0]);
        expect(result.failed).toEqual([expect.objectContaining({ index: 1, code: "ERR_MISSING_PASSWORD" })]);
    });

    it("throws the first error when nothing opens, so the face lockout counts it", async () => {
        ZelfProofModule.decrypt.mockRejectedValue(new Error("Liveness check failed"));

        await expect(
            ZelfKeyModule.retrievePasswordsBulk(
                { faceBase64: "face", clientPublicKey: "k", items: [{ zelfProof: "github" }, { zelfProof: "gmail" }] },
                authToken
            )
        ).rejects.toThrow(/ERR_VERIFICATION_FAILED/);
    });
});

describe("POST /zelf-keys/retrieve/passwords behind the face gate", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(console, "error").mockImplementation(() => {});
        jest.spyOn(console, "warn").mockImplementation(() => {});
        jest.spyOn(console, "info").mockImplementation(() => {});
        mockPasswordRecords();
    });

    afterEach(() => {
        console.error.mockRestore();
        console.warn.mockRestore();
        console.info.mockRestore();
    });

    const run = async (body) => {
        // Like Koa: setting the body without a status answers 200.
        let status;
        let responseBody;
        const ctx = {
            request: { body, ip: "127.0.0.1" },
            state: { user: { ...authToken, session: "s1" } },
            path: "/api/zelf-keys/retrieve/passwords",
            get: () => undefined,
            set: jest.fn(),
            get status() {
                return status;
            },
            set status(value) {
                status = value;
            },
            get body() {
                return responseBody;
            },
            set body(value) {
                responseBody = value;
                if (status === undefined) status = 200;
            },
        };
        await FaceMiddleware.gate("retrieve")(ctx, () => Controller.retrievePasswords(ctx));
        return ctx;
    };

    it("checks and records the capture once for the whole export", async () => {
        const ctx = await run({
            faceBase64: "face",
            clientPublicKey: "client-key",
            items: [{ zelfProof: "github" }, { zelfProof: "gmail" }, { zelfProof: "bank" }],
        });

        expect(ctx.status).toBe(200);
        expect(ctx.body.data.successCount).toBe(3);
        expect(FaceReplay.checkNotReplay).toHaveBeenCalledTimes(1);
        expect(FaceReplay.checkNotReplay).toHaveBeenCalledWith(expect.objectContaining({ action: "retrieve", identifier: "alice@zelf" }));
        expect(FaceReplay.recordReplay).toHaveBeenCalledTimes(1);
        expect(FaceAttemptLimiter.recordSuccessfulAttempt).toHaveBeenCalledTimes(1);
    });

    it("keeps the items and the client key through the face body filter", async () => {
        const ctx = await run({ faceBase64: "face", clientPublicKey: "client-key", items: [{ zelfProof: "github", id: "row-1" }] });

        expect(ctx.request.body.items).toEqual([{ zelfProof: "github", id: "row-1" }]);
        expect(ctx.request.body.clientPublicKey).toBe("client-key");
    });

    it("counts a failed face as one failed attempt and does not record the capture", async () => {
        ZelfProofModule.decrypt.mockRejectedValue(new Error("Liveness check failed"));

        const ctx = await run({ faceBase64: "face", clientPublicKey: "k", items: [{ zelfProof: "github" }, { zelfProof: "gmail" }] });

        expect(ctx.status).toBe(422);
        expect(ctx.body.code).toBe("ERR_VERIFICATION_FAILED");
        expect(FaceAttemptLimiter.recordFailedAttempt).toHaveBeenCalledTimes(1);
        expect(FaceReplay.recordReplay).not.toHaveBeenCalled();
    });

    it("rejects a capture that was already used", async () => {
        FaceReplay.checkNotReplay.mockImplementationOnce(async () => {
            const error = new Error("409:face_replay_detected");
            error.status = 409;
            error.clientCode = "face_replay_detected";
            throw error;
        });

        const ctx = await run({ faceBase64: "face", clientPublicKey: "k", items: [{ zelfProof: "github" }] });

        expect(ctx.status).toBe(409);
        expect(ctx.body.code).toBe("face_replay_detected");
        expect(ZelfProofModule.decrypt).not.toHaveBeenCalled();
    });
});
