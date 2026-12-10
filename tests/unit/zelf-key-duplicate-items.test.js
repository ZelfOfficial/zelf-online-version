jest.mock("../../Repositories/Tags/modules/tags-parts.module", () => ({
    decryptParams: jest.fn(),
    decryptPasswordParams: jest.fn(),
    getFullTagName: jest.fn((tagName, domain) => `${tagName}.${domain || "zelf"}`),
}));

jest.mock("../../Repositories/Tags/modules/tags.module", () => ({
    decryptTag: jest.fn(),
}));

jest.mock("../../Repositories/ZelfProof/modules/zelf-proof.module", () => ({
    encrypt: jest.fn(async () => ({ zelfProof: "proof" })),
    decrypt: jest.fn(),
    ZELFPROOF_CLIENT_ERROR_STATUS: {},
}));

jest.mock("../../Repositories/Tags/modules/qr-zelfproof-extractor.module", () => ({
    generateQRFromZelfProof: jest.fn(async () => "qr"),
}));

jest.mock("../../Repositories/ZelfKeys/modules/zelf-key-ipfs.module", () => ({
    saveZelfKey: jest.fn(async () => ({ id: "new-pin" })),
}));

jest.mock("../../Core/ipfs", () => ({
    pinFile: jest.fn(async () => ({ id: "qr" })),
    filter: jest.fn(async () => []),
    deleteFiles: jest.fn(),
    getFileById: jest.fn(),
}));

jest.mock("../../Repositories/Tags/config/supported-domains", () => ({
    isWalrusStorageSupported: () => false,
    isIPFSStorageSupported: () => true,
    isArweaveStorageSupported: () => false,
    getDomainConfig: () => null,
}));

const TagsPartsModule = require("../../Repositories/Tags/modules/tags-parts.module");
const TagsModule = require("../../Repositories/Tags/modules/tags.module");
const ZelfProofModule = require("../../Repositories/ZelfProof/modules/zelf-proof.module");
const IPFS = require("../../Core/ipfs");
const ZelfKeyModule = require("../../Repositories/ZelfKeys/modules/zelf-key.module");

const authToken = { tagName: "alice", identifier: "alice", domain: "zelf" };

const zotpRow = (id, issuer, username) => ({
    id,
    cid: id,
    publicData: { type: "zotp", issuer, username, category: "alice.zelf_zotp", keyOwner: "alice.zelf" },
});

const passwordRow = (id, website, username) => ({
    id,
    cid: id,
    publicData: { type: "password", website, username, category: "alice.zelf_password", keyOwner: "alice.zelf" },
});

describe("duplicate vault items", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(console, "error").mockImplementation(() => {});
        TagsPartsModule.decryptParams.mockResolvedValue({ face: "face", password: "master" });
        TagsPartsModule.decryptPasswordParams.mockResolvedValue({ password: "site" });
        TagsModule.decryptTag.mockResolvedValue({ publicData: { zelfName: "alice.zelf", plan: "free" } });
        IPFS.filter.mockResolvedValue([]);
    });

    afterEach(() => {
        console.error.mockRestore();
    });

    test("the same email on another issuer is allowed", async () => {
        IPFS.filter.mockImplementation(async (_key, value) =>
            String(value).includes("_zotp") ? [zotpRow("z1", "Notion", "qa@example.com")] : [],
        );

        await ZelfKeyModule.storeData(
            {
                type: "zotp",
                faceBase64: "face",
                issuer: "Vercel",
                username: "qa@example.com",
                setupKey: "JBSWY3DPEHPK3PXP",
            },
            authToken,
        );

        expect(ZelfProofModule.encrypt).toHaveBeenCalled();
    });

    test("the same issuer and account is rejected and nothing is stored", async () => {
        IPFS.filter.mockImplementation(async (_key, value) =>
            String(value).includes("_zotp") ? [zotpRow("z1", "Notion", " QA@example.com ")] : [],
        );

        await expect(
            ZelfKeyModule.storeData(
                {
                    type: "zotp",
                    faceBase64: "face",
                    issuer: " notion ",
                    username: "qa@example.com",
                    setupKey: "JBSWY3DPEHPK3PXP",
                },
                authToken,
            ),
        ).rejects.toMatchObject({
            status: 409,
            clientCode: "ERR_ZOTP_ALREADY_EXISTS",
            details: { id: "z1" },
        });

        expect(ZelfProofModule.encrypt).not.toHaveBeenCalled();
    });

    test("updating that same 2FA record is allowed", async () => {
        IPFS.filter.mockImplementation(async (_key, value) =>
            String(value).includes("_zotp") ? [zotpRow("z1", "Notion", "qa@example.com")] : [],
        );

        await ZelfKeyModule.storeData(
            {
                type: "zotp",
                faceBase64: "face",
                issuer: "Notion",
                username: "qa@example.com",
                setupKey: "JBSWY3DPEHPK3PXP",
                id: "z1",
            },
            authToken,
        );

        expect(ZelfProofModule.encrypt).toHaveBeenCalled();
    });

    test("a second password with the same website and username is rejected", async () => {
        IPFS.filter.mockImplementation(async (_key, value) =>
            String(value).includes("_password") ? [passwordRow("p1", "https://GitHub.com", "Dev@example.com")] : [],
        );

        await expect(
            ZelfKeyModule.storeData(
                {
                    type: "password",
                    faceBase64: "face",
                    website: "https://github.com",
                    username: "dev@example.com",
                    password: "new-secret",
                },
                authToken,
            ),
        ).rejects.toMatchObject({
            clientCode: "ERR_PASSWORD_ALREADY_EXISTS",
            details: { id: "p1" },
        });
    });

    test("an import keeps going and reports duplicate rows instead of failing the batch", async () => {
        IPFS.filter.mockImplementation(async (_key, value) =>
            String(value).includes("_password") ? [passwordRow("p1", "https://github.com", "dev@example.com")] : [],
        );

        const result = await ZelfKeyModule.storePasswordsBulk(
            {
                faceBase64: "face",
                allowPlanOverflow: true,
                passwords: [
                    { website: "https://github.com", username: "dev@example.com", password: "a" },
                    { website: "https://github.com", username: "dev@example.com", password: "b" },
                    { website: "https://gitlab.com", username: "dev@example.com", password: "c" },
                ],
            },
            authToken,
        );

        expect(result.successCount).toBe(1);
        expect(result.failed).toHaveLength(2);
        expect(result.failed.every((row) => row.code === "ERR_PASSWORD_ALREADY_EXISTS")).toBe(true);
    });
});
