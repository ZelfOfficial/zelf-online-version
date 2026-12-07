const mongoose = require("mongoose");
const model = (name, fields, indexes = []) => {
    const schema = new mongoose.Schema(fields, { timestamps: true, collection: name });
    indexes.forEach(([keys, options]) => schema.index(keys, options));
    return mongoose.models[name] || mongoose.model(name, schema);
};
const Organization = model("SecurOrganizations", {
    _id: String, name: String, owner: String, rootDid: String,
    lastCheckIn: Date, recoveryDays: { type: Number, default: 90 },
    successor: String, recoveryRequestedAt: Date,
    revision: { type: Number, default: 1 },
}, [[{ owner: 1 }, {}]]);
const Member = model("SecurMembers", {
    org: String, zelfName: String, did: String, role: String,
    status: String, grant: String, grantHash: String, publicKey: String,
}, [[{ org: 1, zelfName: 1 }, { unique: true }], [{ org: 1, did: 1 }, { unique: true }]]);
const Entry = model("SecurEntries", {
    _id: String, org: { type: String, index: true }, type: { type: String, enum: ["password", "zotp"] },
    title: String, ciphertext: String, author: String, authorKey: String, revision: { type: Number, default: 1 },
});
const Invocation = model("SecurInvocations", { _id: String, expiresAt: Date }, [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);
const Audit = model("SecurAudit", { org: String, actor: String, action: String, target: String }, [[{ org: 1, createdAt: -1 }, {}]]);
module.exports = { Organization, Member, Entry, Invocation, Audit };
