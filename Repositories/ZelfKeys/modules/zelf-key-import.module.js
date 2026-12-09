const { createHash } = require("node:crypto");
const Model = require("../models/zelf-key-import.model");

const isImportId = (id) => typeof id === "string" && /^import_[a-f0-9]{64}$/.test(id);
const fail = (status, code) => { throw Object.assign(new Error(`${status}:${code}`), { status, clientCode: code }); };
const idFor = (owner, importKey) => `import_${createHash("sha256").update(JSON.stringify([owner, importKey])).digest("hex")}`;
const publicRow = (row) => ({ id: row._id, publicData: row.publicData, createdAt: row.createdAt, updatedAt: row.updatedAt, imported: true });

async function find(owner, importKey) {
    const row = await Model.findOne({ _id: idFor(owner, importKey), owner }).lean();
    return row ? publicRow(row) : null;
}

async function save(owner, importKey, publicData, zelfProof) {
    if (!owner || !importKey || typeof zelfProof !== "string" || !zelfProof) fail(400, "ERR_IMPORT_INVALID");
    await Model.init();
    const _id = idFor(owner, importKey);
    try {
        await Model.updateOne({ _id, owner }, { $setOnInsert: { owner, importKey, publicData, zelfProof } }, { upsert: true });
    } catch (error) {
        if (error.code !== 11000) throw error;
    }
    return publicRow(await Model.findOne({ _id, owner }).lean());
}

async function list(owner) {
    return (await Model.find({ owner }).sort({ createdAt: 1, _id: 1 }).lean()).map(publicRow);
}

// Existing credentials keep their slots; imports get the remaining slots in a
// stable order. Upgrades/extra slots immediately unlock them without reimporting.
function applyAccess(rows, legacyCount, limit) {
    const available = limit === null ? Infinity : Math.max(0, limit - legacyCount);
    return rows.map((row, index) => ({ ...row, locked: index >= available, accessReason: index >= available ? "ERR_IMPORTED_PASSWORD_LOCKED" : null }));
}

async function owned(owner, id, { proof = false } = {}) {
    if (!isImportId(id)) fail(404, "ERR_IMPORTED_PASSWORD_NOT_FOUND");
    let query = Model.findOne({ _id: id, owner });
    if (proof) query = query.select("+zelfProof");
    const row = await query.lean();
    if (!row) fail(404, "ERR_IMPORTED_PASSWORD_NOT_FOUND");
    return { ...publicRow(row), ...(proof ? { zelfProof: row.zelfProof } : {}) };
}

async function proof(owner, id, legacyCount, limit) {
    const rows = applyAccess(await list(owner), legacyCount, limit);
    const row = rows.find((row) => row.id === id);
    if (!row) fail(404, "ERR_IMPORTED_PASSWORD_NOT_FOUND");
    if (row.locked) fail(403, "ERR_IMPORTED_PASSWORD_LOCKED");
    return owned(owner, id, { proof: true });
}

async function remove(owner, id) {
    await owned(owner, id);
    return Model.deleteOne({ _id: id, owner });
}

async function replace(owner, id, publicData, zelfProof) {
    const row = await Model.findOneAndUpdate({ _id: id, owner }, { $set: { publicData, zelfProof } }, { new: true }).lean();
    if (!row) fail(404, "ERR_IMPORTED_PASSWORD_NOT_FOUND");
    return publicRow(row);
}

module.exports = { isImportId, idFor, find, save, list, applyAccess, owned, proof, remove, replace };
