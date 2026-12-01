/** Canonical wallet identity is independent of a reservation's `.hold` suffix. */
const referralName = (name) =>
    String(name || "")
        .trim()
        .toLowerCase()
        .replace(/\.hold$/, "");
const recordReferralName = (record) => referralName(record.publicData?.tagName || record.publicData?.zelfName || record.name || record.tagName);

// Older receipts omitted the domain for registration. Check both formats before
// paying, but write the fully qualified key so different domains cannot collide.
const rewardFriendKeys = (name, rewardType) => {
    const fullName = referralName(name);
    return rewardType === "registration" ? [...new Set([`${fullName}.hold`, `${fullName.split(".")[0]}.hold`])] : [fullName];
};

const findReferralRecord = (records, name, rewardType) => {
    const expected = referralName(name);
    const matches = records.filter((record) => recordReferralName(record) === expected);
    if (rewardType === "registration") return matches.find((record) => record.publicData?.type === "hold") || matches[0];
    return matches.find((record) => record.publicData?.type === "mainnet");
};

const groupReferralRecords = (records) => {
    const wallets = new Map();
    for (const record of records) {
        const name = recordReferralName(record);
        if (!name) continue;
        if (!wallets.has(name) || record.publicData?.type === "mainnet") wallets.set(name, record);
    }
    return wallets;
};

const explicitReferralPrice = (record) => {
    const data = record.publicData || {};
    const extra = record.metadata?.extraParams || {};
    if ((data.plan || extra.plan) === "free") return 0;
    const price = data.price ?? extra.price;
    if (price === undefined || price === null || price === "") return null;
    const value = Number(price);
    return Number.isFinite(value) && value >= 0 ? value : 0;
};

/** Referrals that count toward the reward. Existing extras stay as history; new signups are rejected once this is full. */
const DEFAULT_REFERRAL_REWARD_LIMIT = 10;

/** Positive integer cap. Numeric strings count. Booleans, blanks, and fractions do not. */
const positiveReferralLimit = (value) => {
    if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
    if (typeof value !== "string") return null;
    const raw = value.trim();
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * Reward cap for a domain.
 * A positive integer on the license (`tags.referrals.limit`) wins and is not replaced by 10.
 * A bare number or numeric string is that cap (invalid values are 10, not the env).
 * Anything else falls back to `REFERRAL_REWARD_LIMIT`, then 10.
 * @param {Object|number|string} [domainConfig]
 * @returns {number}
 */
const referralRewardLimit = (domainConfig) => {
    if (typeof domainConfig === "number" || typeof domainConfig === "string") {
        return positiveReferralLimit(domainConfig) ?? DEFAULT_REFERRAL_REWARD_LIMIT;
    }

    const fromLicense = positiveReferralLimit(domainConfig?.tags?.referrals?.limit);
    if (fromLicense != null) return fromLicense;

    return positiveReferralLimit(process.env.REFERRAL_REWARD_LIMIT) ?? DEFAULT_REFERRAL_REWARD_LIMIT;
};

const _recordTime = (record) => {
    const raw = record?.publicData?.registeredAt || record?.date_pinned || record?.created_at || record?.publicData?.createdAt;
    const t = raw ? Date.parse(String(raw).replace(" ", "T")) : NaN;
    return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
};

/** Slots left after rewarded friends that are not in this domain's referral list. */
const effectiveReferralLimit = (friends, rewarded, limit) => {
    const externalRewardedCount = [...rewarded].filter((name) => !friends.has(name)).length;
    return Math.max(0, limit - externalRewardedCount);
};

/**
 * Pick which friends count toward the reward: friends already rewarded first, then the earliest
 * referrals until `limit`. Everything else is history (no reward).
 * @param {Map<string, Object>} friends name -> referral record
 * @param {Set<string>} rewarded names already rewarded/being rewarded
 * @param {number} limit
 * @returns {Set<string>}
 */
const countedReferralFriends = (friends, rewarded, limit) => {
    const counted = new Set();
    const effectiveLimit = effectiveReferralLimit(friends, rewarded, limit);
    for (const name of friends.keys()) if (rewarded.has(name) && counted.size < effectiveLimit) counted.add(name);
    const rest = [...friends.entries()].filter(([name]) => !counted.has(name)).sort((a, b) => _recordTime(a[1]) - _recordTime(b[1]));
    for (const [name] of rest) {
        if (counted.size >= effectiveLimit) break;
        counted.add(name);
    }
    return counted;
};

/** Full referral key (`name.domain`), matching the value stored on a friend's record. */
const canonicalReferralTagName = (name, domain) => {
    const normalized = referralName(name);
    if (!normalized) return "";
    if (normalized.includes(".")) return normalized;
    const tld = String(domain || "")
        .replace(/^\./, "")
        .trim()
        .toLowerCase();
    return tld ? `${normalized}.${tld}` : normalized;
};

const _parseJsonObject = (value) => {
    if (value && typeof value === "object") return value;
    if (typeof value !== "string" || !value.trim()) return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_error) {
        return {};
    }
};

/**
 * Referral that a friend's record was registered with, read from whichever copy survives:
 * the expanded `referralTagName`, the `referral` JSON, or the stored `extraParams`.
 * @param {Object} publicData
 * @returns {{ tagName: string, solanaAddress: string }|null}
 */
const referralFromPublicData = (publicData = {}) => {
    const data = publicData || {};
    const referral = _parseJsonObject(data.referral);
    const extra = _parseJsonObject(data.extraParams);
    const tagName = data.referralTagName || referral.tagName || extra.referralTagName;
    if (!tagName) return null;
    return {
        tagName: canonicalReferralTagName(tagName, data.domain),
        solanaAddress: data.referralSolanaAddress || referral.solanaAddress || extra.referralSolanaAddress || "",
    };
};

/**
 * Searchable pin keys that tie a friend to their referrer. `loadReferralRecords` finds friends by
 * the `referralTagName` key, and `_applyPinKeyvalues` deletes any key a re-pin omits, so every
 * re-pin of an existing record must write these two keys again (#706).
 * @param {Object} publicData
 * @returns {{ referral?: string, referralTagName?: string }}
 */
const referralPinKeyvalues = (publicData = {}) => {
    const referral = referralFromPublicData(publicData);
    if (!referral) return {};
    return {
        referral: JSON.stringify({ tagName: referral.tagName, solanaAddress: referral.solanaAddress || undefined }),
        referralTagName: referral.tagName,
    };
};

/**
 * Spots left for a brand-new referral. Uses `countedReferralFriends`, so a new friend is
 * accepted only when they would land inside the same set a reward claim would pay.
 * @param {Map<string, Object>} friends
 * @param {Set<string>} rewarded
 * @param {number} [limit]
 */
const referralCapacity = (friends, rewarded, limit = referralRewardLimit()) => {
    const friendMap = friends instanceof Map ? friends : new Map();
    const rewardedSet = rewarded instanceof Set ? rewarded : new Set(rewarded || []);
    const effectiveLimit = effectiveReferralLimit(friendMap, rewardedSet, limit);
    const counted = countedReferralFriends(friendMap, rewardedSet, limit);
    const spotsRemaining = Math.max(0, effectiveLimit - counted.size);
    // A rewarded friend still occupies one lifetime slot after its storage record disappears.
    // Report the same total the signup gate uses, rather than only the visible records (#706).
    const archivedFriends = [...rewardedSet].filter((name) => !friendMap.has(name)).length;
    return {
        limit,
        counted,
        countedFriends: limit - spotsRemaining,
        archivedFriends,
        spotsRemaining,
        acceptsNewReferrals: spotsRemaining > 0,
    };
};

module.exports = {
    DEFAULT_REFERRAL_REWARD_LIMIT,
    positiveReferralLimit,
    referralRewardLimit,
    countedReferralFriends,
    canonicalReferralTagName,
    referralCapacity,
    referralFromPublicData,
    referralPinKeyvalues,
    referralName,
    rewardFriendKeys,
    findReferralRecord,
    groupReferralRecords,
    explicitReferralPrice,
};
