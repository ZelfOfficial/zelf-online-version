const http = require("http");
const Koa = require("koa");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const { createBodyParser } = require("../../Core/request-body");
const FaceMiddleware = require("../../Repositories/Face/middlewares/face.middleware");
const FaceReplayDigest = require("../../Repositories/Face/models/face-replay-digest.model");
const ZelfKeyMiddleware = require("../../Repositories/ZelfKeys/middlewares/zelf-key.middleware");

// Importing several 2FA accounts (Google Authenticator, Aegis, 2FAS...) sends one store/zotp per
// account, all with the same face capture. This runs the real validation and face gate of that
// route over HTTP; only the encryption that follows is left out.

let memoryServer;
let server;
let baseUrl;
let stored;

const face = "aGVsbG8=";
const importId = "imp_0123456789abcdef";

beforeAll(async () => {
    memoryServer = await MongoMemoryServer.create();
    await mongoose.connect(memoryServer.getUri());
    // The unique digest+identifier+action index exists in production; build it before the tests.
    await FaceReplayDigest.init();

    const app = new Koa();
    app.use(createBodyParser());
    app.use(async (ctx, next) => {
        ctx.state.user = { session: "session-1", tagName: "alice", domain: "zelf", verifiedTagName: "alice.zelf" };
        await next();
    });
    app.use(ZelfKeyMiddleware.storeZOTPValidation);
    app.use(FaceMiddleware.gate("store-zotp"));
    app.use(async (ctx) => {
        stored.push(ctx.request.body.username);
        ctx.body = { data: { type: "zotp" } };
    });

    server = http.createServer(app.callback());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (memoryServer) await memoryServer.stop();
});

beforeEach(async () => {
    stored = [];
    await FaceReplayDigest.deleteMany({});
});

const save = async (username, extra = {}) => {
    const response = await fetch(baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            username,
            setupKey: "JBSWY3DPEHPK3PXP",
            issuer: "GitHub",
            folder: "ZOTP",
            insideFolder: false,
            faceBase64: face,
            protection: "face",
            removePGP: true,
            ...extra,
        }),
    });

    return { status: response.status, code: (await response.json())?.code };
};

describe("importing several 2FA accounts with one face capture", () => {
    it("saves every account that carries the same importId", async () => {
        for (const username of ["one@x.com", "two@x.com", "three@x.com"]) {
            expect(await save(username, { importId })).toEqual({ status: 200, code: undefined });
        }

        expect(stored).toEqual(["one@x.com", "two@x.com", "three@x.com"]);
    });

    it("still rejects a capture used again without an importId", async () => {
        expect((await save("one@x.com")).status).toBe(200);
        expect(await save("two@x.com")).toEqual({ status: 409, code: "face_replay_detected" });
        expect(stored).toEqual(["one@x.com"]);
    });

    it("still rejects the capture for another import", async () => {
        expect((await save("one@x.com", { importId })).status).toBe(200);
        expect(await save("two@x.com", { importId: "imp_another_import_01" })).toEqual({
            status: 409,
            code: "face_replay_detected",
        });
    });

    it("still rejects the capture once the import window has passed", async () => {
        expect((await save("one@x.com", { importId })).status).toBe(200);
        const old = new Date(Date.now() - 16 * 60 * 1000);
        await FaceReplayDigest.collection.updateMany({ action: "store-zotp" }, { $set: { createdAt: old } });

        expect(await save("two@x.com", { importId })).toEqual({ status: 409, code: "face_replay_detected" });
    });

    it("rejects a malformed importId", async () => {
        expect((await save("one@x.com", { importId: "has spaces in it" })).status).toBe(409);
        expect(stored).toEqual([]);
    });
});
