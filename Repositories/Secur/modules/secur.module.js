const { randomUUID } = require("node:crypto");
const { Organization, Member, Entry, Audit } = require("../models/secur.model");
const Auth = require("./secur-authorization.module");
const openpgp = require("openpgp");
const ucans = require("@ucans/ucans");
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const publicMember = row => ({ zelfName: row.zelfName, did: row.did, role: row.role, status: row.status, publicKey: row.publicKey });
const audit = (org, actor, action, target) => Audit.create({ org, actor, action, target });
async function validatePublicKey(armoredKey) {
    try {
        const key = await openpgp.readKey({ armoredKey });
        if (key.isPrivate()) throw new Error('Private keys must stay on the client');
        await key.verifyPrimaryKey(); await key.getEncryptionKey(); await key.getSigningKey();
    } catch { Auth.fail(400, "SECUR_INVALID_PUBLIC_KEY"); }
}

async function discover(user) {
    const caller = Auth.owner(user);
    const memberships = await Member.find({ zelfName: caller, status: "active" }).lean();
    const organizations = await Organization.find({ _id: { $in: memberships.map(m => m.org) } }).lean();
    return { owner: caller, audience: Auth.audience(), organizations: organizations.map(org => ({ ...org, membership: memberships.find(m => m.org === org._id) })) };
}
async function create(body, ctx) {
    const caller = Auth.owner(ctx.state.user);
    if (!uuid(body.id) || !text(body.name, 120) || !/^did:key:z[1-9A-HJ-NP-Za-km-z]{20,200}$/.test(body.rootDid || "") || !text(body.publicKey, 32000)) Auth.fail(400, "SECUR_INVALID_ORGANIZATION");
    const org = { _id: body.id, name: body.name.trim(), rootDid: body.rootDid, owner: caller, lastCheckIn: new Date(), recoveryDays: 90 };
    await Auth.verify(ctx.get("X-Zelf-Ucan"), org, "settings", ctx, { creating: true });
    await validatePublicKey(body.publicKey);
    if (await Organization.countDocuments({ owner: caller }) >= 20) Auth.fail(409, "SECUR_ORGANIZATION_LIMIT");
    try { await Organization.create(org); } catch (error) { if (error.code === 11000) Auth.fail(409, "SECUR_ORGANIZATION_EXISTS"); throw error; }
    try { await Member.create({ org: org._id, zelfName: caller, did: org.rootDid, role: "owner", status: "active", publicKey: body.publicKey }); }
    catch (error) { await Organization.deleteOne({ _id: org._id }); throw error; }
    await audit(org._id, caller, "organization-created", caller);
    return org;
}
async function access(ctx, action) {
    const org = await Organization.findById(ctx.params.org).lean();
    if (!org) Auth.fail(404, "SECUR_ORGANIZATION_NOT_FOUND");
    return { org, ...await Auth.verify(ctx.get("X-Zelf-Ucan"), org, action, ctx) };
}
async function detail(ctx) {
    const { org } = await access(ctx, "read");
    return { ...org, members: (await Member.find({ org: org._id }).lean()).map(publicMember), audit: await Audit.find({ org: org._id }).sort({ createdAt: -1 }).limit(50).lean() };
}
async function saveMember(ctx) {
    const { org, caller, member: actor } = await access(ctx, "members");
    const body = ctx.request.body;
    if (!text(body.zelfName, 120) || body.zelfName !== body.zelfName.toLowerCase() || !body.zelfName.includes(".") || !text(body.publicKey, 32000) || !text(body.did, 250)) Auth.fail(400, "SECUR_INVALID_MEMBER");
    if (body.zelfName === org.owner || body.did === org.rootDid) Auth.fail(403, "SECUR_OWNER_PROTECTED");
    if (actor.role !== "owner" && body.role !== "member") Auth.fail(403, "SECUR_PERMISSION_DENIED");
    const previous = await Member.findOne({ org: org._id, zelfName: body.zelfName }).lean();
    if (actor.role !== "owner" && previous && previous.role !== "member") Auth.fail(403, "SECUR_PERMISSION_DENIED");
    const grantHash = await Auth.validateGrant(body.grant, org, body.did, body.role);
    await validatePublicKey(body.publicKey);
    const row = await Member.findOneAndUpdate({ org: org._id, zelfName: body.zelfName }, { $set: {
        did: body.did, role: body.role, grant: body.grant, grantHash, publicKey: body.publicKey, status: "active",
    } }, { upsert: true, new: true });
    await audit(org._id, caller, "member-granted", body.zelfName);
    return publicMember(row);
}
async function revoke(ctx) {
    const { org, caller, member: actor } = await access(ctx, "members");
    const target = await Member.findOne({ org: org._id, zelfName: ctx.request.body.zelfName }).lean();
    if (!target) Auth.fail(404, "SECUR_MEMBER_NOT_FOUND");
    if (target.role === "owner" || actor.role !== "owner" && target.role !== "member") Auth.fail(403, "SECUR_OWNER_PROTECTED");
    const affected = [target.zelfName], blocked = new Set([target.did]);
    const members = await Member.find({ org: org._id, status: 'active', role: { $ne: 'owner' } }).lean();
    // Persist the cascade as well as enforcing it in UCAN verification. Clients
    // must stop encrypting future entries to descendants of a revoked grant.
    let changed = true;
    while (changed) {
        changed = false;
        for (const member of members) {
            if (blocked.has(member.did) || !member.grant) continue;
            const issuer = ucans.parse(member.grant).payload.iss;
            if (blocked.has(issuer)) { blocked.add(member.did); affected.push(member.zelfName); changed = true; }
        }
    }
    await Member.updateMany({ org: org._id, did: { $in: [...blocked] } }, { $set: { status: "revoked" } });
    await audit(org._id, caller, "member-revoked", target.zelfName);
    const mailboxesPending = await require('../../ZMail/modules/zmail.module').revokeMembers(org._id, affected);
    return { revoked: true, mailboxesPending };
}
async function entries(ctx) {
    const { org } = await access(ctx, "vault-read");
    return Entry.find({ org: org._id }).sort({ updatedAt: -1 }).limit(1000).lean();
}
async function saveEntry(ctx) {
    const { org, caller, member } = await access(ctx, "vault-write");
    const body = ctx.request.body;
    if (!["password", "zotp"].includes(body.type) || !text(body.title, 160) || !text(body.ciphertext, 1_000_000) || !body.ciphertext.startsWith("-----BEGIN PGP MESSAGE-----")) Auth.fail(400, "SECUR_INVALID_ENTRY");
    // No wallet type, seed, plaintext secret or mnemonic can be accepted by this module.
    if (Object.keys(body).some(k => !["id", "type", "title", "ciphertext", "revision"].includes(k))) Auth.fail(400, "SECUR_INVALID_ENTRY");
    let row;
    if (body.id) {
        row = await Entry.findOneAndUpdate({ _id: body.id, org: org._id, revision: body.revision }, { $set: { title: body.title, ciphertext: body.ciphertext, author: caller, authorKey: member.publicKey }, $inc: { revision: 1 } }, { new: true });
        if (!row) Auth.fail(409, "SECUR_ENTRY_CHANGED");
    } else {
        if (await Entry.countDocuments({ org: org._id }) >= 1000) Auth.fail(409, "SECUR_ENTRY_LIMIT");
        row = await Entry.create({ _id: randomUUID(), org: org._id, type: body.type, title: body.title, ciphertext: body.ciphertext, author: caller, authorKey: member.publicKey });
    }
    await audit(org._id, caller, "entry-saved", row._id);
    return row;
}
async function deleteEntry(ctx) {
    const { org, caller } = await access(ctx, "vault-write");
    await Entry.deleteOne({ _id: ctx.params.entry, org: org._id });
    await audit(org._id, caller, "entry-deleted", ctx.params.entry);
    return { deleted: true };
}
async function settings(ctx) {
    const { org, caller } = await access(ctx, "settings");
    if (caller !== org.owner) Auth.fail(403, "SECUR_OWNER_PROTECTED");
    const { successor, recoveryDays } = ctx.request.body;
    if (![30, 60, 90, 180, 365].includes(recoveryDays)) Auth.fail(400, "SECUR_INVALID_RECOVERY_PERIOD");
    if (successor && !await Member.exists({ org: org._id, zelfName: successor, status: "active", role: "admin" })) Auth.fail(400, "SECUR_SUCCESSOR_MUST_BE_ADMIN");
    await Organization.updateOne({ _id: org._id }, { $set: { successor: successor || null, recoveryDays, lastCheckIn: new Date(), recoveryRequestedAt: null }, $inc: { revision: 1 } });
    await audit(org._id, caller, "recovery-policy-updated", successor || "none");
    return { updated: true };
}
async function checkIn(ctx) {
    const { org, caller } = await access(ctx, "settings");
    if (caller !== org.owner) Auth.fail(403, "SECUR_OWNER_PROTECTED");
    await Organization.updateOne({ _id: org._id }, { $set: { lastCheckIn: new Date(), recoveryRequestedAt: null }, $inc: { revision: 1 } });
    await audit(org._id, caller, "owner-check-in", caller);
    return { checkedIn: true };
}
async function recover(ctx) {
    const org = await Organization.findById(ctx.params.org).lean();
    const caller = Auth.owner(ctx.state.user);
    if (!org || org.successor !== caller) Auth.fail(403, "SECUR_RECOVERY_NOT_AUTHORIZED");
    const successor = await Member.findOne({ org: org._id, zelfName: caller, status: "active", role: "admin" }).lean();
    if (!successor) Auth.fail(403, "SECUR_RECOVERY_NOT_AUTHORIZED");
    // A successor proves their own key; expired owner delegations cannot prevent
    // an explicitly configured inactivity recovery. This grants no other actions.
    await Auth.verify(ctx.get("X-Zelf-Ucan"), { ...org, rootDid: successor.did }, "settings", ctx, { creating: true });
    if (Date.now() < new Date(org.lastCheckIn).getTime() + org.recoveryDays * 86400000) Auth.fail(409, "SECUR_OWNER_STILL_ACTIVE");
    if (!org.recoveryRequestedAt) {
        const result = await Organization.updateOne({ _id: org._id, revision: org.revision }, { $set: { recoveryRequestedAt: new Date() }, $inc: { revision: 1 } });
        if (!result.modifiedCount) Auth.fail(409, "SECUR_ORGANIZATION_CHANGED");
        await audit(org._id, caller, "recovery-requested", org.owner);
        return { waitingUntil: new Date(Date.now() + 7*86400000).toISOString() };
    }
    if (Date.now() < new Date(org.recoveryRequestedAt).getTime() + 7*86400000) Auth.fail(409, "SECUR_RECOVERY_WAITING");
    await Organization.db.transaction(async session => {
        const result = await Organization.updateOne({ _id: org._id, revision: org.revision, successor: caller }, {
            $set: { owner: caller, rootDid: successor.did, lastCheckIn: new Date(), successor: null, recoveryRequestedAt: null }, $inc: { revision: 1 },
        }, { session });
        if (!result.modifiedCount) Auth.fail(409, "SECUR_ORGANIZATION_CHANGED");
        await Member.updateMany({ org: org._id, zelfName: { $ne: caller } }, { $set: { status: "revoked" } }, { session });
        const promotion = await Member.updateOne({ _id: successor._id, status: "active", role: "admin", did: successor.did }, { $set: { role: "owner", grant: null, grantHash: null } }, { session });
        if (!promotion.modifiedCount) Auth.fail(409, "SECUR_SUCCESSOR_CHANGED");
        await Audit.create([{ org: org._id, actor: caller, action: "administration-recovered", target: org.owner }], { session });
    });
    const previousMembers = await Member.find({ org: org._id, zelfName: { $ne: caller } }).distinct('zelfName');
    const mailboxesPending = await require('../../ZMail/modules/zmail.module').revokeMembers(org._id, previousMembers);
    return { recovered: true, mailboxesPending };
}
module.exports = { discover, create, detail, saveMember, revoke, entries, saveEntry, deleteEntry, settings, checkIn, recover, access };
