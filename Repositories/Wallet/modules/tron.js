const { ethers } = require("ethers");
const { hexToTronAddress } = require("../../tron/modules/tron-address.util");

/** BIP44 coin type for Tron (SLIP-0044). Same path as TronLink, Trust Wallet and Ledger. */
const TRON_DERIVATION_PATH = "m/44'/195'/0'/0/0";

/**
 * Public Tron wallet of a BIP39 mnemonic. Only public data leaves this function: transactions are
 * signed on the user's device.
 *
 * @param {string} mnemonic
 * @returns {{ address: string, publicKey: string, derivationPath: string }}
 */
const createTronWallet = (mnemonic) => {
    const normalized = String(mnemonic || "")
        .trim()
        .replace(/\s+/g, " ");

    let wallet;
    try {
        wallet = ethers.HDNodeWallet.fromPhrase(normalized, "", TRON_DERIVATION_PATH);
    } catch (_exception) {
        throw new Error("409:wallet_cannot_be_generated_invalid_mnemonic");
    }

    return {
        // A Tron address is the Ethereum address of the key with another prefix and encoding.
        address: hexToTronAddress(wallet.address),
        publicKey: wallet.publicKey,
        derivationPath: TRON_DERIVATION_PATH,
    };
};

module.exports = {
    TRON_DERIVATION_PATH,
    createTronWallet,
};
