const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Imports = require("../../Repositories/ZelfKeys/modules/zelf-key-import.module");
const Model = require("../../Repositories/ZelfKeys/models/zelf-key-import.model");
let mongo;
before(async () => {
    mongo = await MongoMemoryServer.create({ instance: { dbName: "zelf_testing" } });
    await mongoose.connect(mongo.getUri(), { dbName: "zelf_testing" });
    await Model.init();
});
after(async () => { await mongoose.disconnect(); await mongo?.stop(); });

test("all 8 imports survive a 5-password plan; list and writes never disclose proofs", async () => {
    for (let i = 0; i < 8; i++) {
        const row = await Imports.save("importer.zelf", `batch:${i}`, { website: `site-${i}`, type: "password" }, `ciphertext-${i}`);
        assert.equal(row.zelfProof, undefined);
        assert.equal(row.url, undefined);
    }
    const rows = await Imports.list("importer.zelf");
    assert.equal(rows.length, 8);
    assert.equal(JSON.stringify(rows).includes("ciphertext"), false);
    const free = Imports.applyAccess(rows, 0, 5);
    assert.equal(free.filter(row => !row.locked).length, 5);
    assert.equal(free.filter(row => row.locked).length, 3);
    assert.equal((await Imports.proof("importer.zelf", free[0].id, 0, 5)).zelfProof, "ciphertext-0");
    await assert.rejects(Imports.proof("importer.zelf", free[7].id, 0, 5), { clientCode: "ERR_IMPORTED_PASSWORD_LOCKED" });
});

test("upgrade unlocks stored overflow; downgrade locks it again without deleting records", async () => {
    const rows = await Imports.list("importer.zelf");
    assert.ok((await Imports.proof("importer.zelf", rows[7].id, 0, null)).zelfProof);
    await assert.rejects(Imports.proof("importer.zelf", rows[7].id, 0, 5), { status: 403 });
    assert.equal((await Imports.list("importer.zelf")).length, 8);
});

test("existing passwords and purchased slots participate in access", () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ id: `row-${i}` }));
    assert.equal(Imports.applyAccess(rows, 4, 5).filter(row => !row.locked).length, 1);
    assert.equal(Imports.applyAccess(rows, 4, 7).filter(row => !row.locked).length, 3);
    assert.ok(Imports.applyAccess(rows, 10, 5).every(row => row.locked));
    assert.ok(Imports.applyAccess(rows, 10, null).every(row => !row.locked));
});

test("another verified owner cannot read or remove a known import id", async () => {
    const row = (await Imports.list("importer.zelf"))[0];
    await assert.rejects(Imports.owned("attacker.zelf", row.id, { proof: true }), { status: 404 });
    await assert.rejects(Imports.proof("attacker.zelf", row.id, 0, null), { status: 404 });
    await assert.rejects(Imports.remove("attacker.zelf", row.id), { status: 404 });
    assert.equal((await Imports.list("attacker.zelf")).length, 0);
});

test("concurrent retries are idempotent and never replace the original secret", async () => {
    await Promise.all(Array.from({ length: 10 }, () => Imports.save("retry.zelf", "stable-key", { type: "password" }, "encrypted-original")));
    await Imports.save("retry.zelf", "stable-key", {}, "different-proof");
    const rows = await Imports.list("retry.zelf");
    assert.equal(rows.length, 1);
    assert.equal((await Imports.proof("retry.zelf", rows[0].id, 0, 5)).zelfProof, "encrypted-original");
    assert.equal((await Model.findOne({ _id: rows[0].id }).lean()).zelfProof, undefined);
});

test("removing an import preserves the remaining records and frees its slot", async () => {
    const before = await Imports.list("importer.zelf");
    await Imports.remove("importer.zelf", before[0].id);
    const rows = await Imports.list("importer.zelf");
    assert.equal(rows.length, 7);
    assert.ok((await Imports.proof("importer.zelf", before[5].id, 0, 5)).zelfProof);
});


test("editing an imported password keeps it private, owned and in the same plan slot", async () => {
    const created = await Imports.save("edit.zelf", "stable-import", { type:"password", website:"before" }, "old-proof");
    const updated = await Imports.replace("edit.zelf", created.id, { type:"password", website:"after" }, "new-proof");
    assert.equal(updated.id,created.id); assert.equal(updated.zelfProof,undefined); assert.equal(updated.url,undefined);
    assert.equal((await Imports.proof("edit.zelf",created.id,0,5)).zelfProof,"new-proof");
    assert.equal((await Imports.list("edit.zelf")).length,1);
    await assert.rejects(Imports.replace("attacker.zelf",created.id,{},"evil"),{status:404});
});
