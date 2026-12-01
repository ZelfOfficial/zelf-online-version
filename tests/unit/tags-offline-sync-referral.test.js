const { Wallet } = require("ethers");
const { addressSyncMessage } = require("../../Repositories/Tags/modules/address-sync-ownership.util");

jest.mock("../../Repositories/ZelfProof/modules/zelf-proof.module", () => ({
    preview: jest.fn(async () => ({ passwordLayer: "WithoutPassword", publicData: {} })),
    decrypt: jest.fn(),
}));
jest.mock("../../Repositories/ZelfID/modules/zelf-ids-offline.module", () => ({ leaseOffline: jest.fn() }));
jest.mock("../../Repositories/ZelfID/modules/zelf-id-plan.module", () => ({ assertDomainOfferedForNewNames: jest.fn() }));
jest.mock("../../Core/unsupported-networks", () => ({ assertSupportedDomain: jest.fn() }));
jest.mock("../../Repositories/Tags/modules/tag-availability", () => ({ assertTagAvailable: jest.fn() }));
jest.mock("../../Repositories/Tags/modules/tags.module", () => ({
    _findDuplicatedTag: jest.fn(),
    _validateReferral: jest.fn(async () => null),
    previewZelfProof: jest.fn(),
    searchTag: jest.fn(),
}));
jest.mock("../../Repositories/Tags/modules/tags-parts.module", () => ({
    decryptParams: jest.fn(async () => ({ password: "pw" })),
    getTagNameFromPublicData: jest.fn(() => "qa94.zelf"),
}));
jest.mock("../../Repositories/Tags/config/supported-domains", () => ({
    getDomainConfig: () => ({ getTagKey: () => "tagName", name: "zelf" }),
}));
jest.mock("../../Repositories/Tags/modules/qr-zelfproof-extractor.module", () => ({
    extractZelfProofFromQR: jest.fn(),
    generateQRFromZelfProof: jest.fn(async () => "qr"),
}));
jest.mock("../../Repositories/Tags/modules/tags-ipfs.module", () => ({
    insertSearchablePins: jest.fn(async () => ({ id: "pin-2" })),
    deleteFiles: jest.fn(),
}));
jest.mock("../../Repositories/Tags/modules/tags-arweave.module", () => ({ tagRegistration: jest.fn() }));

const ZelfProofModule = require("../../Repositories/ZelfProof/modules/zelf-proof.module");
const TagsModule = require("../../Repositories/Tags/modules/tags.module");
const TagsIPFSModule = require("../../Repositories/Tags/modules/tags-ipfs.module");
const { leaseOfflineTag } = require("../../Repositories/Tags/modules/tags-offline.module");

const owner = new Wallet("0x" + "02".repeat(32));
const VALID_TON = "EQDSMp6iTSQkQYqi9TfHLyYa-EwGdD1MH-4AQliWeII0V_8K";

const signedSync = async () => {
    const payload = { tonAddress: VALID_TON, _syncIssuedAt: String(Math.floor(Date.now() / 1000)) };
    payload._syncSignature = await owner.signMessage(addressSyncMessage("qa94.zelf", payload));
    return payload;
};

const syncWith = async (publicData) => {
    // A legacy proof is not a v4 SenseCrypt proof, so the Tags `_syncOfflineTag` path runs.
    ZelfProofModule.preview.mockImplementation(async ({ stack } = {}) =>
        stack === "v4" ? {} : { passwordLayer: "WithoutPassword", publicData: {} }
    );
    TagsModule.previewZelfProof.mockResolvedValue({ preview: { publicData: { tagName: "qa94.zelf", domain: "zelf" } } });
    TagsModule.searchTag.mockResolvedValue({
        tagObject: {
            publicData: { tagName: "qa94.zelf", ethAddress: owner.address, type: "mainnet", domain: "zelf", ...publicData },
            zelfProofQRCode: "data:image/png;base64,abc",
        },
        ipfs: [{ id: "pin-1", ipfs_pin_hash: "QmOld" }],
    });
    TagsIPFSModule.insertSearchablePins.mockClear();

    await leaseOfflineTag(
        {
            tagName: "qa94",
            domain: "zelf",
            zelfProof: "legacy-proof",
            zelfProofQRCode: "qr",
            sync: true,
            syncPassword: "x",
            syncPublicData: await signedSync(),
        },
        {}
    );

    return TagsIPFSModule.insertSearchablePins.mock.calls[0][0].reserved;
};

describe("tags-offline _syncOfflineTag keeps referral keys (#706)", () => {
    test("writes referralTagName and referral again", async () => {
        const reserved = await syncWith({ referralTagName: "qa99.zelf", referralSolanaAddress: "Sol1" });
        expect(reserved.referralTagName).toBe("qa99.zelf");
        expect(JSON.parse(reserved.referral)).toEqual({ tagName: "qa99.zelf", solanaAddress: "Sol1" });
    });

    test("recovers the referrer from the stored extraParams", async () => {
        const reserved = await syncWith({ extraParams: JSON.stringify({ referralTagName: "qa99.zelf" }) });
        expect(reserved.referralTagName).toBe("qa99.zelf");
    });

    test("adds nothing for a record without a referrer", async () => {
        const reserved = await syncWith({});
        expect(reserved).not.toHaveProperty("referralTagName");
        expect(reserved).not.toHaveProperty("referral");
    });
});
