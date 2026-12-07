const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const openpgp = require('openpgp');
const Stalwart = require('../../Repositories/ZMail/modules/stalwart.client');
const url = process.env.ZMAIL_TEST_STALWART_URL;
const config = { url: url && `${url}/jmap/`,tokenFile:process.env.ZMAIL_TEST_TOKEN_FILE,domain:{id:process.env.ZMAIL_TEST_DOMAIN_ID,name:'zelf.test'} };
let keys, record, password, accountId;
before(async () => {
    if (!url) return;
    assert.ok(/^https?:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url),'Use only an isolated local Stalwart test instance');
    keys = await openpgp.generateKey({type:'ecc',curve:'curve25519',userIDs:[{name:'zMail integration'}],format:'armored'});
    record = { _id:randomUUID(),org:randomUUID(),localPart:`qa${Date.now()}` }; password = randomUUID();
});
test('real Stalwart provisions an encrypted account and safely reconciles a retry',{skip:!url},async () => {
    await Stalwart.validatePublicKey(keys.publicKey);
    accountId = await Stalwart.provision(config,record,keys.publicKey,password);
    assert.ok(accountId);
    assert.equal(await Stalwart.provision(config,record,keys.publicKey,password),accountId);
    await assert.rejects(Stalwart.provision(config,{...record,org:randomUUID()},keys.publicKey,password),{status:409});
    const account = (await Stalwart.call(config,'x:Account/get',{ids:[accountId]})).list[0];
    assert.equal(account.encryptionAtRest['@type'],'Enabled'); assert.equal(account.encryptionAtRest.encryptOnAppend,true);
});
test('real Stalwart disables credentials and denies a subsequent login',{skip:!url},async () => {
    assert.ok(accountId,'Provisioning must succeed first');
    const authorization = `Basic ${Buffer.from(`${record.localPart}@zelf.test:${password}`).toString('base64')}`;
    const before = await fetch(`${url}/.well-known/jmap`,{headers:{authorization}});
    assert.equal(before.status,200);
    await Stalwart.disable(config,accountId);
    const after = await fetch(`${url}/.well-known/jmap`,{headers:{authorization}});
    assert.notEqual(after.status,200);
    const account = (await Stalwart.call(config,'x:Account/get',{ids:[accountId]})).list[0];
    assert.deepEqual(account.credentials,{});
});

after(async () => { if (accountId) await Stalwart.call(config,'x:Account/set',{destroy:[accountId]}); });
