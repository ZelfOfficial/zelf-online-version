const { createBTCWallet } = require("../../Repositories/Wallet/modules/btc");

// BIP39 test vector, BIP84 native segwit receive address m/84'/0'/0'/0/0.
const KNOWN_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const EXPECTED_P2WPKH = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";

describe("createBTCWallet", () => {
	it("derives the native segwit address for the BIP39 test mnemonic", () => {
		const wallet = createBTCWallet(KNOWN_MNEMONIC);
		expect(wallet.address).toBe(EXPECTED_P2WPKH);
	});
});
