const { ethers } = require("ethers");
const { TRON_DERIVATION_PATH, createTronWallet } = require("../../Repositories/Wallet/modules/tron");
const { hexToTronAddress, isTronAddress, toTronAddress } = require("../../Repositories/tron/modules/tron-address.util");
const { validateNetworkAddress } = require("../../Repositories/TxNotifications/modules/address-validation.util");

const KNOWN_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const KNOWN_ADDRESS = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
const USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_HEX = "41a614f803b6fd780986a42c78ec9c7f77e6ded13c";

describe("Tron wallet derivation", () => {
    it("matches the public BIP44 vector other wallets show for the same phrase", () => {
        const wallet = createTronWallet(KNOWN_MNEMONIC);

        expect(TRON_DERIVATION_PATH).toBe("m/44'/195'/0'/0/0");
        expect(wallet.address).toBe(KNOWN_ADDRESS);
        expect(createTronWallet(`  ${KNOWN_MNEMONIC.replace(/ /g, "  ")} `).address).toBe(KNOWN_ADDRESS);
    });

    it("returns public data only", () => {
        const privateKey = ethers.HDNodeWallet.fromPhrase(KNOWN_MNEMONIC, "", TRON_DERIVATION_PATH).privateKey;
        const wallet = createTronWallet(KNOWN_MNEMONIC);

        expect(Object.keys(wallet).sort()).toEqual(["address", "derivationPath", "publicKey"]);
        expect(JSON.stringify(wallet)).not.toContain(privateKey.slice(2));
    });

    it("rejects an invalid mnemonic without repeating it in the error", () => {
        expect(() => createTronWallet("abandon abandon")).toThrow(/^409:wallet_cannot_be_generated_invalid_mnemonic$/);
        expect(() => createTronWallet("")).toThrow(/invalid_mnemonic/);
    });
});

describe("Tron addresses", () => {
    it("converts the hex notations to base58check", () => {
        expect(hexToTronAddress(USDT_HEX)).toBe(USDT);
        expect(hexToTronAddress(USDT_HEX.slice(2))).toBe(USDT);
        expect(hexToTronAddress(`0x${USDT_HEX.slice(2).toUpperCase()}`)).toBe(USDT);
        expect(toTronAddress(USDT)).toBe(USDT);
        expect(hexToTronAddress("a0" + USDT_HEX.slice(2))).toBe("");
        expect(hexToTronAddress(undefined)).toBe("");
    });

    it("checks the checksum, so one wrong character is refused", () => {
        expect(isTronAddress(USDT)).toBe(true);
        expect(isTronAddress(`${USDT.slice(0, -1)}u`)).toBe(false);
        expect(isTronAddress(USDT.toLowerCase())).toBe(false);
        expect(isTronAddress("0xa614f803b6fd780986a42c78ec9c7f77e6ded13c")).toBe(false);
        expect(isTronAddress(null)).toBe(false);
    });

    it("is what the address registration uses", () => {
        expect(validateNetworkAddress("tron", KNOWN_ADDRESS)).toEqual({ key: KNOWN_ADDRESS, queryAddress: KNOWN_ADDRESS });
        expect(validateNetworkAddress("tron", `${KNOWN_ADDRESS.slice(0, -1)}J`)).toBeNull();
        expect(validateNetworkAddress("tron", ` ${KNOWN_ADDRESS}`)).toBeNull();
    });
});
