const crypto = require("crypto");
const bs58 = require("bs58").default || require("bs58");

/** Mainnet address prefix. Every base58 address starts with "T" because of it. */
const TRON_PREFIX = "41";
const TRON_ADDRESS_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

const checksumOf = (payload) => {
    const first = crypto.createHash("sha256").update(payload).digest();
    return crypto.createHash("sha256").update(first).digest().subarray(0, 4);
};

/**
 * Base58check address from its hex form. Accepts the 21-byte form TronGrid uses (`41…`),
 * the bare 20-byte form that event logs use, and either one with `0x`.
 * @param {string} value
 * @returns {string} "" when the value is not an address
 */
const hexToTronAddress = (value) => {
    let hex = String(value || "").trim().toLowerCase().replace(/^0x/, "");
    if (hex.length === 40) hex = `${TRON_PREFIX}${hex}`;
    if (!/^41[0-9a-f]{40}$/.test(hex)) return "";

    const payload = Buffer.from(hex, "hex");
    return bs58.encode(Buffer.concat([payload, checksumOf(payload)]));
};

/** True only when the prefix and the checksum are right, so a mistyped address is refused. */
const isTronAddress = (value) => {
    if (typeof value !== "string" || !TRON_ADDRESS_RE.test(value)) return false;

    let decoded;
    try {
        decoded = Buffer.from(bs58.decode(value));
    } catch (_error) {
        return false;
    }
    if (decoded.length !== 25 || decoded[0] !== 0x41) return false;

    return checksumOf(decoded.subarray(0, 21)).equals(decoded.subarray(21));
};

/** Base58 form of an address that may come in either notation. "" when it is neither. */
const toTronAddress = (value) => (isTronAddress(value) ? value : hexToTronAddress(value));

module.exports = {
    hexToTronAddress,
    isTronAddress,
    toTronAddress,
};
