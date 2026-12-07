const { readFile } = require('node:fs/promises');
const openpgp = require('openpgp');
const { fail } = require('../../Secur/modules/secur-authorization.module');
function configuration(org) {
    let mapping;
    try { mapping = JSON.parse(process.env.ZMAIL_ORGANIZATION_DOMAINS || '{}')[org]; } catch { fail(503, 'ZMAIL_CONFIGURATION_INVALID'); }
    const server = process.env.ZMAIL_STALWART_URL, tokenFile = process.env.ZMAIL_STALWART_TOKEN_FILE;
    if (!server || !tokenFile || !mapping?.id || !mapping?.name) fail(503, 'ZMAIL_NOT_CONFIGURED');
    const url = new URL(server);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !/^[a-z0-9.-]+$/i.test(mapping.name)) fail(503, 'ZMAIL_CONFIGURATION_INVALID');
    return { url: new URL('/jmap/', url).href, tokenFile, domain: mapping };
}
async function call(config, method, args) {
    const token = (await readFile(config.tokenFile, 'utf8')).trim();
    const response = await fetch(config.url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ using: ['urn:ietf:params:jmap:core','urn:stalwart:jmap'], methodCalls: [[method,args,'m']] }),
    });
    if (!response.ok) fail(502, 'ZMAIL_SERVER_UNAVAILABLE');
    const result = (await response.json()).methodResponses?.find(row => row[2] === 'm');
    if (!result || result[0] !== method) fail(502, 'ZMAIL_SERVER_REJECTED_REQUEST');
    return result[1];
}
async function validatePublicKey(armoredKey) {
    if (typeof armoredKey !== 'string' || armoredKey.length > 32000) fail(400, 'ZMAIL_INVALID_PUBLIC_KEY');
    try {
        const key = await openpgp.readKey({ armoredKey });
        if (key.isPrivate()) fail(400, 'ZMAIL_PRIVATE_KEY_FORBIDDEN');
        await key.verifyPrimaryKey(); await key.getEncryptionKey();
        return key;
    } catch { fail(400, 'ZMAIL_INVALID_PUBLIC_KEY'); }
}
async function provision(config, record, publicKey, password) {
    // Detect an already-created account after a lost HTTP response using a stable,
    // server-owned provenance marker; never adopt an unrelated mailbox by name.
    const marker = `Zelf Secur ${record.org}:${record._id}`;
    let accountId;
    const query = await call(config, 'x:Account/query', { filter: { domainId: config.domain.id, name: record.localPart } });
    if (query.ids?.length) {
        const existing = (await call(config, 'x:Account/get', { ids: query.ids })).list?.find(row => row.name === record.localPart && row.domainId === config.domain.id);
        if (existing) {
            if (existing.description !== marker) fail(409, 'ZMAIL_ADDRESS_ALREADY_EXISTS');
            accountId = existing.id;
            if (existing.encryptionAtRest?.['@type'] === 'Enabled' && existing.encryptionAtRest.encryptOnAppend && Object.keys(existing.credentials || {}).length) return accountId;
        }
    }
    // Reserve the address without login or delivery permissions. Public keys are
    // account-scoped in Stalwart: activate only after registering this user's key.
    if (!accountId) {
        const reserved = await call(config, 'x:Account/set', { create: { mailbox: {
            '@type': 'User', name: record.localPart, domainId: config.domain.id, description: marker,
            credentials: {}, roles: { '@type': 'Custom', roleIds: {} }, permissions: { '@type': 'Replace', enabledPermissions: {}, disabledPermissions: {} },
        } } });
        accountId = reserved.created?.mailbox?.id;
        if (!accountId) fail(502, 'ZMAIL_ACCOUNT_CREATION_FAILED');
    }
    const key = await call(config, 'x:PublicKey/set', { accountId, create: { key: { key: publicKey, description: marker } } });
    const keyId = key.created?.key?.id;
    if (!keyId) fail(502, 'ZMAIL_KEY_REGISTRATION_FAILED');
    const result = await call(config, 'x:Account/set', { update: { [accountId]: {
        credentials: { '0': { '@type': 'Password', secret: password } },
        roles: { '@type': 'User' }, permissions: { '@type': 'Inherit' },
        encryptionAtRest: { '@type': 'Enabled', publicKey: keyId, encryptOnAppend: true, allowSpamTraining: false, headerProtection: 'noConfidentiality' },
    } } });
    if (!Object.hasOwn(result.updated || {}, accountId)) fail(502, 'ZMAIL_ACCOUNT_CREATION_FAILED');
    return accountId;
}
async function disable(config, id) {
    const result = await call(config, 'x:Account/set', { update: { [id]: { credentials: {}, roles: { '@type': 'Custom', roleIds: {} }, permissions: { '@type': 'Replace', enabledPermissions: {}, disabledPermissions: {} } } } });
    if (!Object.hasOwn(result.updated || {}, id)) fail(502, 'ZMAIL_REVOCATION_PENDING');
}
module.exports = { configuration, call, validatePublicKey, provision, disable };
