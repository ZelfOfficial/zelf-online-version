const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Usage = require("../models/vault-legacy-relay-usage.model");
const { assertRelaySession } = require("./vault-legacy-relay-policy.module");

const fail = (code, status) => Object.assign(new Error(code), { code, status });
const IMAGE_MAX = 512 * 1024;

// Native clients send one cropped ID photo and one selfie. Never proxy arbitrary
// provider paths, options, or galleries, and never persist the biometric images.
const normalizeRequest = (body) => {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw fail("FACE_COMPARE_INVALID_REQUEST", 400);
    const image = (list) => {
        if (!Array.isArray(list) || list.length !== 1 || typeof list[0] !== "string") throw fail("FACE_COMPARE_INVALID_IMAGE", 400);
        const value = list[0].replace(/^data:image\/(?:jpeg|png);base64,/, "");
        if (value.length < 16 || value.length > IMAGE_MAX || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
            throw fail("FACE_COMPARE_INVALID_IMAGE", 400);
        }
        const bytes = Buffer.from(value, "base64");
        const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        if ((!jpeg && !png) || bytes.toString("base64") !== value) throw fail("FACE_COMPARE_INVALID_IMAGE", 400);
        return value;
    };
    return { gallery: [image(body.gallery)], probe: [image(body.probe)], cropFace: false, expensesGroup: "inheritance_validation", search_mode: "FAST" };
};

const normalizeResponse = (body) => {
    const score = body?.data?.result?.score;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
        throw fail("FACE_COMPARE_PROVIDER_FAILED", 502);
    }
    return { data: { result: { score } } };
};

const takeBudget = async (identity, ip, now = Date.now()) => {
    // Shared Mongo counters enforce the same budget across PM2 workers. Fail
    // closed when the store is unavailable instead of opening a paid API proxy.
    if (mongoose.connection.readyState !== 1) throw fail("FACE_COMPARE_UNAVAILABLE", 503);
    const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
    const minute = Math.floor(now / 60000);
    const day = Math.floor(now / 86400000);
    const buckets = [
        [`face-compare:id:${hash(identity)}:${minute}`, 6],
        [`face-compare:ip:${hash(ip || "missing")}:${minute}`, 12],
        [`face-compare:ip-day:${hash(ip || "missing")}:${day}`, 60],
        [`face-compare:global:${day}`, 1000],
    ];
    for (const [key, limit] of buckets) {
        let row;
        try {
            row = await Usage.findOneAndUpdate({ key }, { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now + 2 * 86400000) } }, { upsert: true, new: true }).lean();
        } catch (error) {
            if (error.code !== 11000) throw fail("FACE_COMPARE_UNAVAILABLE", 503);
            row = await Usage.findOneAndUpdate({ key }, { $inc: { count: 1 } }, { new: true }).lean();
        }
        if (!row) throw fail("FACE_COMPARE_UNAVAILABLE", 503);
        if (row.count > limit) throw fail("FACE_COMPARE_RATE_LIMITED", 429);
    }
};

const compare = async ({ body, legacyUser, ip }) => {
    assertRelaySession(legacyUser);
    const payload = normalizeRequest(body);
    const token = String(process.env.VERIFIK_FACE_COMPARE_TOKEN || "").trim();
    if (!token) throw fail("FACE_COMPARE_UNAVAILABLE", 503);
    await takeBudget(legacyUser.identifier, ip);
    let response;
    try {
        response = await fetch("https://api.verifik.co/v2/face-recognition/compare", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(30000),
            redirect: "error",
        });
        if (!response.ok) throw fail("FACE_COMPARE_PROVIDER_FAILED", 502);
        return normalizeResponse(await response.json());
    } catch (error) {
        if (error.code === "FACE_COMPARE_PROVIDER_FAILED") throw error;
        throw fail("FACE_COMPARE_UNAVAILABLE", 503);
    }
};

module.exports = { normalizeRequest, normalizeResponse, takeBudget, compare };
