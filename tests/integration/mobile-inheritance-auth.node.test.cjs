const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Koa = require("koa");
const Router = require("koa-router");
const bodyParser = require("koa-bodyparser");
const request = require("supertest");
const jwt = require("jsonwebtoken");

// Load the application's config before overriding test-only secrets. No server.js,
// cron, production database connection or external provider is started here.
require("../../Core/config");
process.env.LEGACY_JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.VERIFIK_FACE_COMPARE_TOKEN = "";
process.env.LEGACY_VAULT_REGISTRY_ADDRESS = "0x1111111111111111111111111111111111111111";
const { TOKEN_TYPES } = require("../../Core/jwt-claims");
const Usage = require("../../Repositories/VaultLegacy/models/vault-legacy-relay-usage.model");
const { takeBudget } = require("../../Repositories/VaultLegacy/modules/vault-legacy-face.module");
const registerRoutes = require("../../Repositories/VaultLegacy/routes/vault-legacy.routes");
const app = new Koa();
const router = new Router();
registerRoutes(router);
app.use(bodyParser({ jsonLimit: "2mb" })).use(router.routes()).use(router.allowedMethods());
const api = request(app.callback());
const token = jwt.sign({ typ: TOKEN_TYPES.vaultLegacy, identifier: "mobile-stability-test" }, process.env.LEGACY_JWT_SECRET, { expiresIn: 300 });
const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array(32).fill(0), 0xff, 0xd9]).toString("base64");
let mongo;

before(async () => {
    // This starts a real disposable mongod process, not a database mock.
    mongo = await MongoMemoryServer.create({ instance: { dbName: "zelf_testing" } });
    await mongoose.connect(mongo.getUri(), { dbName: "zelf_testing" });
    await Usage.init();
});
after(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

test("actual registered routes reject anonymous access", async () => {
    for (const path of ["face/compare"]) {
        const response = await api.post(`/api/vault-legacy/${path}`).send({});
        assert.equal(response.status, 401);
    }
});
test("general API tokens cannot authorize inheritance calls", async () => {
    const wrong = jwt.sign({ typ: "access", identifier: "mobile-stability-test" }, process.env.LEGACY_JWT_SECRET);
    const response = await api.post("/api/vault-legacy/face/compare").auth(wrong, { type: "bearer" }).send({});
    assert.equal(response.status, 401);
    assert.equal(response.body.code, "INVALID_TOKEN_TYPE");
});
test("actual face route validates the images before contacting provider", async () => {
    const response = await api.post("/api/vault-legacy/face/compare").auth(token, { type: "bearer" }).send({ gallery: ["not-image"], probe: [image] });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, "FACE_COMPARE_INVALID_IMAGE");
});
test("unconfigured provider fails explicitly and does not return images", async () => {
    const response = await api.post("/api/vault-legacy/face/compare").auth(token, { type: "bearer" }).send({ gallery: [image], probe: [image] });
    assert.equal(response.status, 503);
    assert.equal(response.body.code, "FACE_COMPARE_UNAVAILABLE");
    assert.equal(response.headers["cache-control"], "no-store");
    assert.ok(!JSON.stringify(response.body).includes(image));
});
test("Mongo counters enforce the identity budget under concurrent requests", async () => {
    const results = await Promise.allSettled(Array.from({ length: 16 }, () => takeBudget("concurrent-test", "192.0.2.51")));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 6);
    for (const result of results.filter(r => r.status === "rejected")) assert.equal(result.reason.status, 429);
});
test("changing identity does not bypass the IP budget", async () => {
    const results = await Promise.allSettled(Array.from({ length: 18 }, (_, index) => takeBudget(`identity-${index}`, "192.0.2.52")));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 12);
});
