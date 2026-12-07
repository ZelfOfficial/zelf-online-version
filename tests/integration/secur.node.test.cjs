const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const ucans = require('@ucans/ucans');
const openpgp = require('openpgp');
const Koa = require('koa');
const Router = require('koa-router');
const bodyParser = require('koa-bodyparser');
const jwt = require('koa-jwt');
const jsonwebtoken = require('jsonwebtoken');
const request = require('supertest');
const Models = require('../../Repositories/Secur/models/secur.model');
const Auth = require('../../Repositories/Secur/modules/secur-authorization.module');
let mongo, http, owner, admin, member, outsider, pgp, org;
const secret = randomUUID();
const path = suffix => `/api/secur/organizations${suffix || ''}`;
async function principal(name) { return { name, key: await ucans.EdKeypair.create(), grant: null }; }
async function delegation(from, to, role, orgId = org) {
    return ucans.encode(await ucans.build({ issuer: from.key, audience: to.key.did(), lifetimeInSeconds: 3600, addNonce: true,
        capabilities: Auth.ROLE_ACTIONS[role].map(action => Auth.capability(orgId, action)), proofs: from.grant ? [from.grant] : [] }));
}
async function token(person, action, method, url, body, options = {}) {
    return ucans.encode(await ucans.build({ issuer: person.key, audience: Auth.audience(), lifetimeInSeconds: 120, addNonce: true,
        capabilities: [Auth.capability(org, action)], facts: [{ requestHash: Auth.requestHash(method, url, body) }], proofs: person.grant ? [person.grant] : [], ...options }));
}
async function call(person, method, suffix, body = {}, action = 'read', override) {
    const url = path(suffix);
    const capability = override || await token(person, action, method, url, body);
    return http[method](url).set('Authorization', `Bearer ${jsonwebtoken.sign({ verifiedTagName: person.name }, secret, { expiresIn: 60 })}`)
        .set('X-Zelf-Ucan', capability).send(method === 'get' ? undefined : body);
}
async function grant(from, to, role) {
    to.grant = await delegation(from, to, role);
    const result = await call(from, 'post', `/${org}/members`, { zelfName: to.name, did: to.key.did(), role, publicKey: pgp.publicKey, grant: to.grant }, 'members');
    assert.equal(result.status, 200, JSON.stringify(result.body));
}
before(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ dbName: 'zelf_testing' }] });
    await mongoose.connect(mongo.getUri(), { dbName: 'zelf_testing' });
    await Promise.all(Object.values(Models).map(m => m.init()));
    [owner, admin, member, outsider] = await Promise.all(['owner.zelf','admin.zelf','member.zelf','outside.zelf'].map(principal));
    pgp = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519', userIDs: [{ name: 'Integration test' }], format: 'armored' });
    const app = new Koa(), router = new Router();
    // Real signed session JWTs represent the verified-owner stamp supplied by the existing session hydrator.
    app.use(jwt({ secret })); app.use(bodyParser());
    require('../../Repositories/Secur/routes/secur.routes')(router);
    app.use(router.routes()).use(router.allowedMethods()); http = request(app.callback());
    org = randomUUID();
});
after(async () => { await mongoose.disconnect(); await mongo?.stop(); });
test('create organization with proof of root key and a verified session; no claimed-name fallback', async () => {
    const result = await call(owner, 'post', '', { id: org, name: 'QA company', rootDid: owner.key.did(), publicKey: pgp.publicKey }, 'settings');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.throws(() => Auth.owner({ tagName: 'owner', identifier: 'owner', domain: 'zelf' }), { status: 401 });
    assert.equal((await call(outsider, 'get', `/${org}`)).status, 403);
    assert.equal((await http.get(path()).set('Authorization', `Bearer ${jsonwebtoken.sign({ tagName: 'owner.zelf' }, secret)}`)).status, 401);
});
test('grant admin and attenuated member, verify signature, audience, request binding and replay prevention', async () => {
    await grant(owner, admin, 'admin'); await grant(admin, member, 'member');
    assert.equal((await call(member, 'get', `/${org}`)).status, 200);
    assert.equal((await call(member, 'post', `/${org}/members`, {}, 'members')).status, 403);
    const url = path(`/${org}/check-in`);
    const signed = await token(owner, 'settings', 'post', url, {});
    assert.equal((await call(owner, 'post', `/${org}/check-in`, { injected: true }, 'settings', signed)).status, 403);
    assert.equal((await call(owner, 'post', `/${org}/check-in`, {}, 'settings', signed)).status, 200);
    assert.equal((await call(owner, 'post', `/${org}/check-in`, {}, 'settings', signed)).status, 409);
    const wrongAudience = await token(owner, 'read', 'get', path(`/${org}`), {}, { audience: 'did:web:evil.example' });
    assert.equal((await call(owner, 'get', `/${org}`, {}, 'read', wrongAudience)).status, 403);
    const expired = await token(owner, 'read', 'get', path(`/${org}`), {}, { expiration: Math.floor(Date.now()/1000)-10 });
    assert.equal((await call(owner, 'get', `/${org}`, {}, 'read', expired)).status, 403);
    const foreign = await token(owner, 'read', 'get', path(`/${org}`), {}, { capabilities: [Auth.capability(randomUUID(), 'read')] });
    assert.equal((await call(owner, 'get', `/${org}`, {}, 'read', foreign)).status, 403);
});
test('vault persists real client-encrypted secrets; rejects wallets and plaintext, checks edit revision', async () => {
    const ciphertext = await openpgp.encrypt({ message: await openpgp.createMessage({ text: JSON.stringify({ secret: 'private-test-password' }) }), encryptionKeys: await openpgp.readKey({ armoredKey: pgp.publicKey }), format: 'armored' });
    const result = await call(member, 'post', `/${org}/vault`, { title: 'QA password', type: 'password', ciphertext }, 'vault-write');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const rows = (await call(member, 'get', `/${org}/vault`, {}, 'vault-read')).body.data;
    assert.equal(rows.length, 1); assert.equal(JSON.stringify(rows).includes('private-test-password'), false);
    const plain = await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: rows[0].ciphertext }), decryptionKeys: await openpgp.readPrivateKey({ armoredKey: pgp.privateKey }) });
    assert.equal(JSON.parse(plain.data).secret, 'private-test-password');
    for (const body of [{ type: 'wallet', title: 'Seed', ciphertext }, { type: 'password', title: 'No', ciphertext, secret: 'plaintext' }]) assert.equal((await call(member, 'post', `/${org}/vault`, body, 'vault-write')).status, 400);
    const update = { id: rows[0]._id, revision: rows[0].revision, title: 'Edited', type: 'password', ciphertext };
    assert.equal((await call(member, 'post', `/${org}/vault`, update, 'vault-write')).status, 200);
    assert.equal((await call(member, 'post', `/${org}/vault`, update, 'vault-write')).status, 409);
    assert.equal((await call(outsider, 'get', `/${org}/vault`, {}, 'vault-read')).status, 403);
});
test('revoking an administrator also rejects their descendant delegations immediately', async () => {
    assert.equal((await call(owner, 'post', `/${org}/revoke`, { zelfName: admin.name }, 'members')).status, 200);
    assert.equal((await call(admin, 'get', `/${org}`)).status, 403);
    assert.equal((await call(member, 'get', `/${org}/vault`, {}, 'vault-read')).status, 403);
    assert.equal((await Models.Member.findOne({ org, zelfName: member.name })).status, 'revoked');
    await grant(owner, admin, 'admin');
    assert.equal((await call(admin, 'get', `/${org}`)).status, 200);
    // Renewing a parent must not reactivate grants issued under the revoked delegation.
    assert.equal((await call(member, 'get', `/${org}`)).status, 403);
});
test('inactivity recovery waits, can be cancelled by owner and atomically replaces authority', async () => {
    assert.equal((await call(owner, 'post', `/${org}/settings`, { successor: admin.name, recoveryDays: 30 }, 'settings')).status, 200);
    const recovery = () => call({ ...admin, grant: null }, 'post', `/${org}/recover`, {}, 'settings');
    assert.equal((await recovery()).body.code, 'SECUR_OWNER_STILL_ACTIVE');
    await Models.Organization.updateOne({ _id: org }, { lastCheckIn: new Date(Date.now()-31*86400000) });
    assert.ok((await recovery()).body.data.waitingUntil);
    assert.equal((await recovery()).body.code, 'SECUR_RECOVERY_WAITING');
    assert.equal((await call(owner, 'post', `/${org}/check-in`, {}, 'settings')).status, 200);
    assert.equal((await recovery()).body.code, 'SECUR_OWNER_STILL_ACTIVE');
    await Models.Organization.updateOne({ _id: org }, { lastCheckIn: new Date(Date.now()-31*86400000), recoveryRequestedAt: new Date(Date.now()-8*86400000) });
    const done = await recovery(); assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((await Models.Organization.findById(org)).owner, admin.name);
    assert.equal((await call(owner, 'get', `/${org}`)).status, 403);
    assert.equal((await call({ ...admin, grant: null }, 'get', `/${org}`)).status, 200);
});
