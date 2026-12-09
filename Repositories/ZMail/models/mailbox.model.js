const mongoose = require('mongoose');
const schema = new mongoose.Schema({
    _id: String, org: String, zelfName: String, localPart: String, address: String,
    accountId: String, state: { type: String, enum: ['provisioning','active','revocation-pending','revoked'] },
}, { collection: 'ZMailMailboxes', timestamps: true });
schema.index({ org: 1, localPart: 1 }, { unique: true });
module.exports = mongoose.models.ZMailMailbox || mongoose.model('ZMailMailbox',schema);
