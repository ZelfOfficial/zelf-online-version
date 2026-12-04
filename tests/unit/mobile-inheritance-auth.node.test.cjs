const test = require("node:test");
const assert = require("node:assert/strict");
const Face = require("../../Repositories/VaultLegacy/modules/vault-legacy-face.module");

const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array(32).fill(0), 0xff, 0xd9]).toString("base64");
test("face proxy only permits one image pair and pins provider options", () => {
    assert.deepEqual(Face.normalizeRequest({ gallery: [image], probe: [`data:image/jpeg;base64,${image}`], cropFace: true, expensesGroup: "other", search_mode: "SLOW" }), {
        gallery: [image], probe: [image], cropFace: false, expensesGroup: "inheritance_validation", search_mode: "FAST",
    });
});
test("face proxy rejects oversized, malformed and non-image payloads", () => {
    for (const bad of [[], [image, image], ["http://localhost/private"], ["A".repeat(512 * 1024 + 4)], [Buffer.from("this is not an image").toString("base64")]]) {
        assert.throws(() => Face.normalizeRequest({ gallery: bad, probe: [image] }), { code: "FACE_COMPARE_INVALID_IMAGE" });
    }
});
test("provider responses expose only a finite similarity score", () => {
    assert.deepEqual(Face.normalizeResponse({ data: { gallery: [image], result: { score: 0.9 } }, privateMetadata: "not returned" }), { data: { result: { score: 0.9 } } });
    for (const score of [null, "0.9", NaN, Infinity, -1, 1.1]) {
        assert.throws(() => Face.normalizeResponse({ data: { result: { score } } }), { code: "FACE_COMPARE_PROVIDER_FAILED" });
    }
});
test("face proxy rejects missing session before touching any provider", async () => {
    await assert.rejects(Face.compare({ body: {}, legacyUser: null }), { status: 401 });
});
