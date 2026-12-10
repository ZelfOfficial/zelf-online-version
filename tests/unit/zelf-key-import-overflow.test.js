jest.mock("../../Repositories/Tags/modules/tags-parts.module", () => ({
    decryptParams: jest.fn(),
    decryptPasswordParams: jest.fn(),
    getFullTagName: jest.fn((tagName, domain) => {
        const resolvedDomain = domain || "zelf";
        if (tagName && tagName.includes(`.${resolvedDomain}`)) return tagName;
        return `${tagName}.${resolvedDomain}`;
    }),
}));

jest.mock("../../Repositories/Tags/modules/tags.module", () => ({
    decryptTag: jest.fn(),
}));

jest.mock("../../Repositories/Tags/modules/tags-search.module", () => ({
    searchTag: jest.fn(),
}));

jest.mock("../../Repositories/ZelfProof/modules/zelf-proof.module", () => ({
    encrypt: jest.fn(),
    decrypt: jest.fn(),
}));

jest.mock("../../Repositories/Tags/modules/qr-zelfproof-extractor.module", () => ({
    generateQRFromZelfProof: jest.fn(),
}));

jest.mock("../../Repositories/ZelfKeys/modules/zelf-key-ipfs.module", () => ({
    saveZelfKey: jest.fn(),
}));

jest.mock("../../Core/ipfs", () => ({
    pinFile: jest.fn(),
    filter: jest.fn(),
    deleteFiles: jest.fn(),
    getFileById: jest.fn(),
}));

jest.mock("../../Repositories/Tags/config/supported-domains", () => ({
    isWalrusStorageSupported: () => false,
    isIPFSStorageSupported: () => true,
    isArweaveStorageSupported: () => false,
    getDomainConfig: () => ({
        zelfkeys: { planLimits: { free: { passwords: 2 } } },
    }),
}));

const config = require("../../Core/config");
const TagsPartsModule = require("../../Repositories/Tags/modules/tags-parts.module");
const TagsModule = require("../../Repositories/Tags/modules/tags.module");
const TagsSearch = require("../../Repositories/Tags/modules/tags-search.module");
const ZelfProofModule = require("../../Repositories/ZelfProof/modules/zelf-proof.module");
const QRZelfProofExtractor = require("../../Repositories/Tags/modules/qr-zelfproof-extractor.module");
const IPFS = require("../../Core/ipfs");
const ZelfKeyModule = require("../../Repositories/ZelfKeys/modules/zelf-key.module");

const authToken = { tagName: "alice", identifier: "alice", domain: "zelf" };

const passwordRows = (count) =>
    Array.from({ length: count }, (_, index) => ({
        id: `password-${index}`,
        cid: `cid-password-${index}`,
        publicData: {
            category: "alice.zelf_password",
            keyOwner: "alice.zelf",
            type: "password",
            website: `https://site${index}.example`,
            username: `user${index}`,
            timestamp: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        },
        created_at: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
    }));

describe("password import stores past the license cap and locks the overflow", () => {
    let originalPrice;

    beforeAll(() => {
        originalPrice = config.token.priceUsd;
        config.token.priceUsd = 0.05;
    });

    afterAll(() => {
        config.token.priceUsd = originalPrice;
    });

    beforeEach(() => {
        config.token.priceUsd = 0.05;
        jest.clearAllMocks();
        jest.spyOn(console, "error").mockImplementation(() => {});
        jest.spyOn(console, "warn").mockImplementation(() => {});

        TagsPartsModule.decryptParams.mockResolvedValue({ face: "decrypted-face", password: undefined });
        TagsModule.decryptTag.mockResolvedValue({ publicData: { plan: "free", type: "mainnet", zelfName: "alice.zelf" } });
        TagsSearch.searchTag.mockResolvedValue({
            tagObject: { publicData: { plan: "free", type: "mainnet", zelfName: "alice.zelf" } },
        });
        TagsPartsModule.decryptPasswordParams.mockResolvedValue({ password: "site-secret" });
        ZelfProofModule.encrypt.mockResolvedValue({ zelfProof: "mock-proof" });
        ZelfProofModule.decrypt.mockResolvedValue({ publicData: { type: "password" } });
        QRZelfProofExtractor.generateQRFromZelfProof.mockResolvedValue("mock-qr");
        require("../../Repositories/ZelfKeys/modules/zelf-key-ipfs.module").saveZelfKey.mockResolvedValue({ id: "new-pin" });
        IPFS.filter.mockImplementation(async (_key, value) => (String(value).includes("_password") ? passwordRows(2) : []));
    });

    afterEach(() => {
        console.error.mockRestore();
        console.warn.mockRestore();
    });

    test("a manual save still stops at the license cap", async () => {
        await expect(
            ZelfKeyModule.storeData(
                {
                    type: "password",
                    website: "https://new.example",
                    username: "new@example.com",
                    password: "secret",
                    faceBase64: "face",
                },
                authToken,
            ),
        ).rejects.toMatchObject({ clientCode: "ERR_PLAN_LIMIT_REACHED", details: { limit: 2, plan: "free" } });
        expect(ZelfProofModule.encrypt).not.toHaveBeenCalled();
    });

    test("import stores every row and the list locks the ones past the license cap", async () => {
        const result = await ZelfKeyModule.storePasswordsBulk(
            {
                faceBase64: "face",
                removePGP: true,
                allowPlanOverflow: true,
                passwords: [
                    { website: "https://one.example", username: "one", password: "a" },
                    { website: "https://two.example", username: "two", password: "b" },
                ],
            },
            authToken,
        );

        expect(result.successCount).toBe(2);
        expect(result.failedCount).toBe(0);
    });

    test("the list keeps the oldest license slots open and locks the rest", async () => {
        IPFS.filter.mockImplementation(async (_key, value) => (String(value).includes("_password") ? passwordRows(3) : []));

        const listed = await ZelfKeyModule.listData({ category: "password", annotatePlanLocks: true }, authToken);
        const open = listed.data.filter((row) => row.planLocked === false).map((row) => row.id);
        const locked = listed.data.filter((row) => row.planLocked).map((row) => row.id);

        expect(open).toEqual(["password-0", "password-1"]);
        expect(locked).toEqual(["password-2"]);
        expect(listed.data.find((row) => row.id === "password-2").planLock.limit).toBe(2);
    });

    test("without the import flag the extra rows still fail", async () => {
        const result = await ZelfKeyModule.storePasswordsBulk(
            {
                faceBase64: "face",
                removePGP: true,
                passwords: [
                    { website: "https://one.example", username: "one", password: "a" },
                    { website: "https://two.example", username: "two", password: "b" },
                ],
            },
            authToken,
        );

        expect(result.successCount).toBe(0);
        expect(result.failed.every((row) => row.code === "ERR_PLAN_LIMIT_REACHED")).toBe(true);
        expect(result.failed[0].limit).toBe(2);
    });

    test("opening a locked password returns ERR_PLAN_ITEM_LOCKED before the proof is decrypted", async () => {
        IPFS.filter.mockImplementation(async (_key, value) => (String(value).includes("_password") ? passwordRows(3) : []));

        await expect(
            ZelfKeyModule.retrieveData({ zelfProof: "proof", faceBase64: "face", type: "password", id: "password-2" }, authToken),
        ).rejects.toMatchObject({ clientCode: "ERR_PLAN_ITEM_LOCKED", details: { limit: 2, kind: "password" } });

        expect(ZelfProofModule.decrypt).not.toHaveBeenCalled();

        ZelfProofModule.decrypt.mockClear();
        await ZelfKeyModule.retrieveData({ zelfProof: "proof", faceBase64: "face", type: "password", id: "password-0" }, authToken);
        expect(ZelfProofModule.decrypt).toHaveBeenCalled();
    });
});
