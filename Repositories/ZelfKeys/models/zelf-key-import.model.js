const mongoose = require("mongoose");

// Imported proofs stay private. In particular, overflow entries must never be pinned
// to public IPFS/Walrus or returned in a successful import response.
const schema = new mongoose.Schema({
    _id: { type: String },
    owner: { type: String, required: true, index: true },
    importKey: { type: String, required: true },
    publicData: { type: mongoose.Schema.Types.Mixed, required: true },
    zelfProof: { type: String, required: true, select: false },
}, { timestamps: true, collection: "ZelfKeyImports" });
schema.index({ owner: 1, importKey: 1 }, { unique: true });
schema.index({ owner: 1, createdAt: 1, _id: 1 });
module.exports = mongoose.models.ZelfKeyImport || mongoose.model("ZelfKeyImport", schema);
