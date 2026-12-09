const { randomUUID } = require('node:crypto');
const Mailbox = require('../models/mailbox.model');
const Secur = require('../../Secur/modules/secur.module');
const { Member, Audit } = require('../../Secur/models/secur.model');
const { fail } = require('../../Secur/modules/secur-authorization.module');
const Stalwart = require('./stalwart.client');
async function list(ctx) { const { org } = await Secur.access(ctx, 'mail'); return Mailbox.find({ org: org._id }).lean(); }
async function create(ctx) {
    const { org, caller } = await Secur.access(ctx,'mail');
    const config = Stalwart.configuration(org._id), body = ctx.request.body;
    if (Object.keys(body).some(k => !['localPart','zelfName','publicKey','password'].includes(k)) || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(body.localPart || '') || typeof body.password !== 'string' || body.password.length < 16 || body.password.length > 200) fail(400,'ZMAIL_INVALID_MAILBOX');
    if (!await Member.exists({ org: org._id, zelfName: body.zelfName, status:'active' })) fail(400,'ZMAIL_MEMBER_REQUIRED');
    await Stalwart.validatePublicKey(body.publicKey);
    await Mailbox.init();
    let row = await Mailbox.findOne({ org: org._id, localPart: body.localPart });
    if (row && (row.zelfName !== body.zelfName || row.state !== 'provisioning')) fail(409, 'ZMAIL_ADDRESS_ALREADY_EXISTS');
    if (!row) {
        try { row = await Mailbox.create({ _id: randomUUID(), org: org._id, zelfName: body.zelfName, localPart: body.localPart, address: `${body.localPart}@${config.domain.name}`, state:'provisioning' }); }
        catch (error) { if (error.code === 11000) fail(409,'ZMAIL_PROVISIONING_IN_PROGRESS'); throw error; }
    }
    const accountId = await Stalwart.provision(config, row, body.publicKey, body.password);
    row.accountId = accountId; row.state = 'active'; await row.save();
    await Audit.create({ org: org._id, actor: caller, action:'mailbox-created', target:row.address });
    return row.toObject();
}
async function revoke(ctx) {
    const { org, caller } = await Secur.access(ctx,'mail');
    const row = await Mailbox.findOne({ _id: ctx.params.mailbox, org:org._id });
    if (!row?.accountId) fail(404,'ZMAIL_MAILBOX_NOT_FOUND');
    row.state = 'revocation-pending'; await row.save();
    await Stalwart.disable(Stalwart.configuration(org._id), row.accountId);
    row.state = 'revoked'; await row.save();
    await Audit.create({ org:org._id, actor:caller, action:'mailbox-revoked', target:row.address });
    return { revoked:true };
}
// Vault revocation must also start revocation of linked mail accounts. Failures
// remain visible and retryable; never report a mailbox as revoked before the MTA
// has removed its credentials and permissions.
async function revokeMembers(org, names) {
    const rows = await Mailbox.find({ org, zelfName: { $in: names }, state: { $ne: 'revoked' }, accountId: { $exists: true } });
    let pending = 0;
    for (const row of rows) {
        row.state = 'revocation-pending'; await row.save();
        try { await Stalwart.disable(Stalwart.configuration(org), row.accountId); row.state = 'revoked'; await row.save(); }
        catch { ++pending; }
    }
    return pending;
}
module.exports = { list, create, revoke, revokeMembers };
