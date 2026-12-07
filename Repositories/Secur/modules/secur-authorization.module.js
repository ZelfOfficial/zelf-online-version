const { createHash } = require("node:crypto");
const ucans = require("@ucans/ucans");
const { Member, Invocation } = require("../models/secur.model");
const { normalizeZelfName } = require("../../Tags/modules/zelf-name.util");
const fail = (status, code) => { throw Object.assign(new Error(`${status}:${code}`), { status, clientCode: code }); };
const audience = () => process.env.SECUR_UCAN_AUDIENCE || "did:web:v4.zelf.world";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const canonical = (value) => JSON.stringify(value, function (_, item) {
    return item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item;
});
const requestHash = (method, path, body) => hash(`${method.toUpperCase()} ${path}\n${canonical(body || {})}`);
const capability = (org, action) => ({ with: { scheme: "secur", hierPart: org }, can: { namespace: "secur", segments: [action] } });
const ROLE_ACTIONS = {
    owner: ["read", "members", "vault-read", "vault-write", "settings", "mail"],
    admin: ["read", "members", "vault-read", "vault-write", "mail"],
    member: ["read", "vault-read", "vault-write"],
};
function owner(user) {
    if (!user?.verifiedTagName) fail(401, "ERR_ZELF_IDENTITY_REQUIRED");
    const name = normalizeZelfName(user.verifiedTagName, user.domain || "zelf").zelfName;
    if (!name) fail(401, "ERR_ZELF_IDENTITY_REQUIRED");
    return name;
}

async function verify(token, org, action, ctx, { creating = false } = {}) {
    if (typeof token !== "string" || token.length > 64000) fail(403, "SECUR_PERMISSION_DENIED");
    let parsed;
    try { parsed = await ucans.validate(token); } catch { fail(403, "SECUR_INVALID_UCAN"); }
    const caller = owner(ctx.state.user);
    const member = creating ? { did: org.rootDid, role: "owner", status: "active" } : await Member.findOne({ org: org._id, zelfName: caller }).lean();
    if (!member || member.status !== "active" || member.did !== parsed.payload.iss || !ROLE_ACTIONS[member.role]?.includes(action)) fail(403, "SECUR_PERMISSION_DENIED");
    const now = Math.floor(Date.now() / 1000);
    if (parsed.payload.exp > now + 300 || !parsed.payload.fct?.some(fact => fact.requestHash === requestHash(ctx.method, ctx.path, ctx.request.body))) fail(403, "SECUR_INVOCATION_MISMATCH");
    const result = await ucans.verify(token, {
        audience: audience(), requiredCapabilities: [{ capability: capability(org._id, action), rootIssuer: org.rootDid }],
        isRevoked: async proof => {
            if (proof.payload.iss === org.rootDid && proof.payload.aud === audience()) return false;
            if (proof.payload.aud === audience()) return false; // Leaf is bound to active member above.
            const delegated = await Member.findOne({ org: org._id, did: proof.payload.aud, status: "active" }).lean();
            return !delegated || delegated.grantHash !== hash(ucans.encode(proof));
        },
    });
    if (!result.ok) fail(403, "SECUR_PERMISSION_DENIED");
    if (ctx.method !== "GET") {
        try { await Invocation.create({ _id: hash(token), expiresAt: new Date(parsed.payload.exp * 1000) }); }
        catch (error) { if (error.code === 11000) fail(409, "SECUR_INVOCATION_REPLAY"); throw error; }
    }
    return { caller, member };
}

async function validateGrant(grant, org, did, role) {
    if (typeof grant !== "string" || grant.length > 48000 || !ROLE_ACTIONS[role] || role === "owner") fail(400, "SECUR_INVALID_GRANT");
    let decoded;
    try { decoded = await ucans.validate(grant); } catch { fail(400, "SECUR_INVALID_GRANT"); }
    if (decoded.payload.aud !== did || decoded.payload.exp > Math.floor(Date.now()/1000) + 366*86400) fail(400, "SECUR_INVALID_GRANT");
    const allowed = ROLE_ACTIONS[role].map(action => capability(org._id, action));
    // Disallow wildcard/foreign capabilities even when a parent has broader authority.
    if (decoded.payload.att.some(cap => !allowed.some(a => canonical(a) === canonical(cap)))) fail(400, "SECUR_INVALID_GRANT");
    const result = await ucans.verify(grant, { audience: did,
        requiredCapabilities: allowed.map(cap => ({ capability: cap, rootIssuer: org.rootDid })),
        isRevoked: async proof => {
            if (proof.payload.aud === did) return false;
            const parent = await Member.findOne({ org: org._id, did: proof.payload.aud, status: "active" }).lean();
            return !parent || parent.grantHash !== hash(ucans.encode(proof));
        },
    });
    if (!result.ok) fail(400, "SECUR_INVALID_GRANT");
    return hash(grant);
}
module.exports = { fail, owner, audience, capability, canonical, requestHash, hash, verify, validateGrant, ROLE_ACTIONS };
