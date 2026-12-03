#!/usr/bin/env node
/**
 * Restore the `referralTagName` and `referral` pin keys on friends whose pins lost them (#706).
 *
 * Cause: address sync re-pinned the friend's record without those keys, and `_applyPinKeyvalues` deletes every
 * key a re-pin leaves out. `loadReferralRecords` finds friends by the `referralTagName` key, so the friend
 * disappeared from the referrer's list. The referrer is still stored on the referral reward record.
 *
 * Source of truth: Mongo `tagsreferralrewards` (status pending, processing or completed). Friends who never had a
 * reward record cannot be recovered here.
 *
 * Usage (dry run is the default and writes nothing):
 *   node scripts/backfill-referral-keys.js                          dry run for every rewarded friend
 *   node scripts/backfill-referral-keys.js --only=qa94.zelf,qa95    dry run for these friends only
 *   node scripts/backfill-referral-keys.js --only=qa94.zelf --apply backs up each pin, then writes the missing keys
 *   node scripts/backfill-referral-keys.js --restore=<backup.json>  dry run of the undo (add --apply to undo)
 *
 * Options: --backup-dir=DIR (default ./referral-key-backfill-backups)  --env-file=PATH (default ./.env)
 *
 * Safety rules:
 *   - Additive only. It never removes or changes a key that already has a value.
 *   - A pin that already has a different `referralTagName` or `referral` referrer is skipped.
 *   - A friend with more than one referrer in the reward records is skipped as ambiguous.
 *   - A pin that would pass 10 keyvalues is skipped (the next address sync moves addresses to overflow pages).
 *   - The pin's full keyvalues are saved to the backup directory first. If that file cannot be written, nothing is written.
 *   - It never prints the Mongo URI or the Pinata token.
 *
 * Environment: MONGODB_URI, PINATA_JWT (the production account), optional MONGODB_DB (default "zelf").
 */
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { MongoClient } = require("mongodb");
const { canonicalReferralTagName, referralName } = require("../Repositories/Tags/modules/referral-reward.util");

const PINATA_API = "https://api.pinata.cloud/v3/files/public";
const MAX_KEYVALUES = 10;
const REWARD_COLLECTION = "tagsreferralrewards";
const COUNTED_STATUSES = ["pending", "processing", "completed"];

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
    const hit = args.find((arg) => arg.startsWith(`${name}=`));
    return hit ? hit.slice(name.length + 1) : null;
};

const APPLY = flag("--apply");
const RESTORE = option("--restore");
const ONLY = (option("--only") || "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
const BACKUP_DIR = path.resolve(option("--backup-dir") || "referral-key-backfill-backups");
const ENV_FILE = path.resolve(option("--env-file") || ".env");

/** Remove anything that looks like a URI or a token from an error before it is printed. */
const clean = (error) =>
    String(error?.response?.data ? JSON.stringify(error.response.data) : error?.message || error)
        .replace(/mongodb(\+srv)?:\/\/\S+/gi, "<uri>")
        .replace(/Bearer\s+\S+/gi, "Bearer <token>")
        .slice(0, 300);

const friendName = (reward) => {
    const name = referralName(reward.tagName);
    return name.includes(".") ? name : `${name}.${reward.domain || "zelf"}`;
};

const referrerName = (reward) => canonicalReferralTagName(reward.referralTagName, reward.referralDomain || reward.domain);

/** Same name rules as `--only`: a bare name takes the zelf domain. */
const onlyNames = () => new Set(ONLY.map((name) => (referralName(name).includes(".") ? referralName(name) : `${referralName(name)}.zelf`)));

const parseReferral = (value) => {
    if (value && typeof value === "object") return value;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_error) {
        return null;
    }
};

/** Decide what, if anything, to write on one pin. Pure, so it can be tested without Pinata or Mongo. */
const planPin = (keyvalues = {}, referrer) => {
    const wanted = canonicalReferralTagName(referrer.tagName, referrer.domain);
    const have = keyvalues.referralTagName ? canonicalReferralTagName(keyvalues.referralTagName, keyvalues.domain) : "";
    const haveReferral = keyvalues.referral ? parseReferral(keyvalues.referral) : null;
    const haveReferralName = haveReferral?.tagName ? canonicalReferralTagName(haveReferral.tagName, keyvalues.domain) : "";

    if (keyvalues.referral && !haveReferral) return { skip: "the referral key is not valid JSON" };
    if (have && have !== wanted) return { skip: `already has a different referrer (${have})` };
    if (haveReferralName && haveReferralName !== wanted) return { skip: `referral key has a different referrer (${haveReferralName})` };

    const add = {};
    if (!keyvalues.referralTagName) add.referralTagName = wanted;
    if (!keyvalues.referral) add.referral = JSON.stringify({ tagName: wanted, solanaAddress: referrer.solanaAddress || undefined });
    if (!Object.keys(add).length) return { skip: "already has the referral keys", ok: true };
    if (Object.keys(keyvalues).length + Object.keys(add).length > MAX_KEYVALUES) {
        return { skip: `would pass ${MAX_KEYVALUES} keyvalues (${Object.keys(keyvalues).length} now)` };
    }
    return { add };
};

const pinataClient = () => {
    const jwt = process.env.PINATA_JWT;
    if (!jwt) throw new Error("Missing PINATA_JWT");
    return axios.create({ headers: { Authorization: `Bearer ${jwt}` }, timeout: 30000 });
};

/** Zelf pins store the name under `zelfName`; older domains use `tagName`. Match the name exactly in either. */
const NAME_KEYS = ["zelfName", "tagName"];

const listByTagName = async (http, name) => {
    const found = new Map();
    for (const key of NAME_KEYS) {
        const response = await http.get(PINATA_API, { params: { [`keyvalues[${key}]`]: name, limit: 20 } });
        for (const file of response.data?.data?.files || []) {
            if (String(file.keyvalues?.[key] || "").toLowerCase() === name) found.set(file.id, file);
        }
    }
    return [...found.values()];
};

/** The record the search uses: the mainnet pin if there is one, otherwise the hold. */
const findFriendPin = async (http, name) => {
    const mainnet = (await listByTagName(http, name)).filter((file) => file.keyvalues?.type !== "hold");
    if (mainnet.length > 1) return { error: `${mainnet.length} pins share the name ${name}` };
    if (mainnet.length === 1) return { file: mainnet[0] };
    const holds = await listByTagName(http, `${name}.hold`);
    if (holds.length > 1) return { error: `${holds.length} hold pins share the name ${name}.hold` };
    return holds.length === 1 ? { file: holds[0] } : { missing: true };
};

const getFile = async (http, id) => (await http.get(`${PINATA_API}/${id}`)).data.data;

const putKeyvalues = async (http, id, keyvalues) => (await http.put(`${PINATA_API}/${id}`, { keyvalues })).data;

const loadRewards = async () => {
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
    await client.connect();
    try {
        const col = client.db(process.env.MONGODB_DB || "zelf").collection(REWARD_COLLECTION);
        const filter = { status: { $in: COUNTED_STATUSES } };
        const only = onlyNames();
        if (only.size) {
            // Registration rewards store the friend as `name.hold` (older receipts omit the domain).
            const bare = [...only].map((name) => name.split(".")[0]);
            filter.tagName = { $in: [...only, ...bare, ...[...only].map((name) => `${name}.hold`), ...bare.map((name) => `${name}.hold`)] };
        }
        return await col
            .find(filter, { projection: { tagName: 1, domain: 1, referralTagName: 1, referralDomain: 1, referralSolanaAddress: 1, status: 1 } })
            .toArray();
    } finally {
        await client.close();
    }
};

const groupByFriend = (rewards) => {
    const friends = new Map();
    for (const reward of rewards) {
        const name = friendName(reward);
        const referrer = { tagName: referrerName(reward), domain: reward.referralDomain || reward.domain, solanaAddress: reward.referralSolanaAddress };
        const entry = friends.get(name) || { name, referrers: new Map() };
        entry.referrers.set(referrer.tagName, referrer);
        friends.set(name, entry);
    }
    const only = onlyNames();
    return [...friends.values()].filter((friend) => !only.size || only.has(friend.name));
};

const restore = async () => {
    const backup = JSON.parse(fs.readFileSync(path.resolve(RESTORE), "utf8"));
    const http = pinataClient();
    console.log(`Mode: ${APPLY ? "RESTORE (writes)" : "RESTORE DRY RUN"} | ${backup.pins.length} pin(s) in ${path.basename(RESTORE)}\n`);
    for (const pin of backup.pins) {
        const now = await getFile(http, pin.id);
        const undo = {};
        for (const key of Object.keys(pin.added)) {
            if (now.keyvalues?.[key] === pin.added[key]) undo[key] = null;
        }
        console.log(`• ${pin.friend} (${pin.id}): ${Object.keys(undo).length ? `remove ${Object.keys(undo).join(", ")}` : "nothing to undo"}`);
        if (APPLY && Object.keys(undo).length) {
            await putKeyvalues(http, pin.id, undo);
            const after = await getFile(http, pin.id);
            console.log(`   restored: ${Object.keys(undo).every((key) => !(key in (after.keyvalues || {})))}`);
        }
    }
};

const main = async () => {
    require("dotenv").config({ path: ENV_FILE });
    if (RESTORE) return restore();
    if (!process.env.MONGODB_URI) throw new Error("Missing MONGODB_URI");

    const http = pinataClient();
    const friends = groupByFriend(await loadRewards());
    console.log(`Mode: ${APPLY ? "APPLY" : "DRY RUN"} | db ${process.env.MONGODB_DB || "zelf"} | ${friends.length} rewarded friend(s)${ONLY.length ? ` (only: ${ONLY.join(", ")})` : ""}\n`);
    if (APPLY && !ONLY.length) throw new Error("--apply needs --only=name1,name2. Apply to everyone is not supported.");

    const results = [];
    for (const friend of friends) {
        const row = { friend: friend.name };
        try {
            if (friend.referrers.size > 1) {
                row.skip = `ambiguous: ${[...friend.referrers.keys()].join(", ")}`;
            } else {
                const referrer = [...friend.referrers.values()][0];
                row.referrer = referrer.tagName;
                const found = await findFriendPin(http, friend.name);
                if (found.error) row.skip = found.error;
                else if (found.missing) row.skip = "no pin found";
                else {
                    const plan = planPin(found.file.keyvalues || {}, referrer);
                    row.pinId = found.file.id;
                    row.type = found.file.keyvalues?.type;
                    row.before = found.file.keyvalues || {};
                    if (plan.skip) {
                        row.skip = plan.skip;
                        row.ok = Boolean(plan.ok);
                    } else row.add = plan.add;
                }
            }
        } catch (error) {
            row.skip = `error: ${clean(error)}`;
        }
        results.push(row);
    }

    const fix = results.filter((row) => row.add);
    const already = results.filter((row) => row.ok);
    const skipped = results.filter((row) => row.skip && !row.ok);
    for (const row of results) {
        const label = row.add ? `WOULD ADD ${Object.keys(row.add).join("+")} -> ${row.referrer}` : row.ok ? "OK (already has keys)" : `SKIP: ${row.skip}`;
        if (ONLY.length || row.add || !row.ok) console.log(`• ${row.friend}${row.pinId ? ` [${row.pinId}, ${row.type}]` : ""}: ${label}`);
    }
    console.log(`\nSummary: ${fix.length} to fix, ${already.length} already fine, ${skipped.length} skipped (of ${results.length}).`);
    for (const reason of [...new Set(skipped.map((row) => row.skip.replace(/\(.*\)/, "").replace(/qa\S+/gi, "").trim()))]) {
        console.log(`  skipped: ${reason} x${skipped.filter((row) => row.skip.replace(/\(.*\)/, "").replace(/qa\S+/gi, "").trim() === reason).length}`);
    }

    if (!APPLY) {
        console.log("\nDry run only. Nothing was written.");
        return;
    }
    if (!fix.length) return console.log("\nNothing to apply.");

    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const backupFile = path.join(BACKUP_DIR, `referral-keys-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    const backup = {
        createdAt: new Date().toISOString(),
        note: "Keyvalues before the backfill. Undo with --restore=<this file> --apply (removes only the keys that were added).",
        pins: fix.map((row) => ({ friend: row.friend, id: row.pinId, referrer: row.referrer, before: row.before, added: row.add })),
    };
    fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2), { flag: "wx", mode: 0o600 });
    console.log(`\nBackup written: ${backupFile}`);

    for (const row of fix) {
        // Send the full merged set so the write is additive whether Pinata merges or replaces.
        await putKeyvalues(http, row.pinId, { ...row.before, ...row.add });
        const after = await getFile(http, row.pinId);
        const kept = Object.keys(row.before).every((key) => after.keyvalues?.[key] === row.before[key]);
        const added = Object.keys(row.add).every((key) => after.keyvalues?.[key] === row.add[key]);
        console.log(`${kept && added ? "UPDATED" : "CHECK  "} ${row.friend} (${row.pinId}): keys added=${added} existing keys unchanged=${kept}`);
    }
};

if (require.main === module) {
    main().catch((error) => {
        console.error("Failed:", clean(error));
        process.exit(1);
    });
}

module.exports = { planPin, groupByFriend, friendName, referrerName };
