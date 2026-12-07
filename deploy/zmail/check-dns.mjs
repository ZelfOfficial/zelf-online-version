#!/usr/bin/env node
import { resolveMx, resolveTxt, resolve4, reverse } from 'node:dns/promises';
const [domain, host, selector] = process.argv.slice(2);
const valid = value => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value || '') && !value.endsWith('.example');
if (!valid(domain) || !valid(host) || !/^[a-z0-9_-]+$/i.test(selector || '')) throw new Error('Usage: node check-dns.mjs DOMAIN MAIL_HOST DKIM_SELECTOR');
let failed = false;
const check = async (label, fn) => { try { if (!await fn()) throw new Error('Missing or unexpected DNS record'); console.log(`PASS ${label}`); } catch (error) { failed = true; console.error(`FAIL ${label}: ${error.message}`); } };
await check('MX points to mail host', async () => (await resolveMx(domain)).some(r => r.exchange.toLowerCase() === host.toLowerCase()));
await check('one SPF policy', async () => (await resolveTxt(domain)).filter(r => r.join('').startsWith('v=spf1 ')).length === 1);
await check('DMARC policy', async () => (await resolveTxt(`_dmarc.${domain}`)).some(r => /^v=DMARC1;/i.test(r.join(''))));
await check('DKIM public key', async () => (await resolveTxt(`${selector}._domainkey.${domain}`)).some(r => /(?:^|;)\s*p=\S+/.test(r.join(''))));
await check('forward and reverse IPv4 DNS', async () => { const ips = await resolve4(host); return (await Promise.all(ips.map(ip => reverse(ip).then(names => names.includes(host))))).every(Boolean); });
process.exitCode = failed ? 1 : 0;
