jest.mock("../../Repositories/Tags/modules/tags.module", () => ({
    decryptTag: jest.fn(async () => ({})),
}));

jest.mock("../../Repositories/Tags/modules/tags-search.module", () => ({
    searchTag: jest.fn(),
}));

jest.mock("../../Repositories/Tags/config/supported-domains", () => ({
    getDomainConfig: jest.fn(() => ({
        getTagKey: () => "tagName",
        name: "zelf",
    })),
}));

jest.mock("../../Repositories/ZelfProof/modules/zelf-proof.module", () => {
    const actual = jest.requireActual("../../Repositories/ZelfProof/modules/zelf-proof.module");
    return {
        ...actual,
        previewWithLegacyFallback: jest.fn(async () => ({ passwordLayer: "WithoutPassword" })),
    };
});

jest.mock("../../Repositories/ZelfNameService/modules/zns-token.module", () => ({
    isAccountActive: jest.fn(async () => true),
    giveTokensAfterPurchase: jest.fn(async () => "sig-first"),
}));

jest.mock("../../Repositories/ZelfNameService/modules/zns-search.module", () => ({
    searchZelfName: jest.fn(),
}));

jest.mock("../../Repositories/ZelfNameService/modules/zns-transaction-detector.module", () => ({
    hasSentZNSTokens: jest.fn(),
}));

jest.mock("../../Core/ipfs", () => ({
    filter: jest.fn(async () => []),
    pinFile: jest.fn(async () => ({ IpfsHash: "cid-first" })),
    unPinFiles: jest.fn(),
    retrieve: jest.fn(),
}));

jest.mock("../../Repositories/Rewards/models/rewards.model", () => {
    function Reward(doc) {
        Object.assign(this, doc);
        this._id = "mongo-reward-id";
        this.save = jest.fn(async () => this);
        Reward.instances.push(this);
    }
    Reward.instances = [];
    Reward.findOne = jest.fn(async () => null);
    Reward.deleteOne = jest.fn(async () => ({ deletedCount: 0 }));
    return Reward;
});

jest.mock("../../Repositories/Session/models/session.model", () => ({
    findById: jest.fn(),
}));

const TagsModule = require("../../Repositories/Tags/modules/tags.module");
const TagsSearchModule = require("../../Repositories/Tags/modules/tags-search.module");
const ZNSTokenModule = require("../../Repositories/ZelfNameService/modules/zns-token.module");
const ZNSTransactionDetector = require("../../Repositories/ZelfNameService/modules/zns-transaction-detector.module");
const IPFS = require("../../Core/ipfs");
const Session = require("../../Repositories/Session/models/session.model");
const Model = require("../../Repositories/Rewards/models/rewards.model");
const { rewardFirstTransaction } = require("../../Repositories/Rewards/modules/rewards.module");
const Controller = require("../../Repositories/Rewards/controllers/rewards.controller");

const authUser = { session: "session-1", domain: "zelf" };

const verifiedSession = (verifiedTagName = "owner.zelf") => ({
    status: "active",
    verifiedTagName,
    verifiedUntil: new Date(Date.now() + 60_000),
    domain: "zelf",
});

const tagObject = {
    zelfProof: "proof",
    publicData: {
        type: "hold",
        solanaAddress: "SoLanaAddress111",
        tagName: "owner.zelf",
        hasPassword: "false",
        domain: "zelf",
    },
};

beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.REWARDS_FIRST_TRANSACTION_ENABLED;
    delete process.env.REWARDS_FIRST_TRANSACTION_AMOUNT;
    Model.instances = [];
    jest.spyOn(console, "error").mockImplementation(() => {});
    Session.findById.mockImplementation(() => ({ lean: async () => verifiedSession() }));
    TagsSearchModule.searchTag.mockResolvedValue({ tagObject });
    TagsModule.decryptTag.mockResolvedValue({});
    IPFS.filter.mockResolvedValue([]);
    IPFS.pinFile.mockResolvedValue({ IpfsHash: "cid-first" });
    ZNSTransactionDetector.hasSentZNSTokens.mockResolvedValue({
        hasSent: true,
        transactionCount: 1,
        totalAmountSent: 1,
        lastTransaction: { signature: "chain-tx" },
    });
    ZNSTokenModule.giveTokensAfterPurchase.mockResolvedValue("sig-first");
});

afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.REWARDS_FIRST_TRANSACTION_ENABLED;
    delete process.env.REWARDS_FIRST_TRANSACTION_AMOUNT;
});

describe("first transaction reward ownership", () => {
    const body = { tagName: "owner", domain: "zelf", faceBase64: "face-ok" };

    test("pays 20 ZNS when the switch is unset or blank", async () => {
        for (const value of [undefined, ""]) {
            if (value === undefined) delete process.env.REWARDS_FIRST_TRANSACTION_ENABLED;
            else process.env.REWARDS_FIRST_TRANSACTION_ENABLED = value;
            delete process.env.REWARDS_FIRST_TRANSACTION_AMOUNT;

            jest.clearAllMocks();
            Model.instances = [];
            Session.findById.mockImplementation(() => ({ lean: async () => verifiedSession() }));
            TagsSearchModule.searchTag.mockResolvedValue({ tagObject });
            TagsModule.decryptTag.mockResolvedValue({});
            IPFS.filter.mockResolvedValue([]);
            IPFS.pinFile.mockResolvedValue({ IpfsHash: "cid-first" });
            ZNSTransactionDetector.hasSentZNSTokens.mockResolvedValue({
                hasSent: true,
                transactionCount: 1,
                totalAmountSent: 1,
                lastTransaction: { signature: "chain-tx" },
            });
            ZNSTokenModule.giveTokensAfterPurchase.mockResolvedValue("sig-first");

            const ctx = { request: { body }, state: { user: authUser } };

            await Controller.firstTransactionReward(ctx);

            expect(ctx.status).toBe(200);
            expect(ctx.body.success).toBe(true);
            expect(ctx.body.reward.amount).toBe(20);
            expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledTimes(1);
            expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(20, "SoLanaAddress111");
            expect(Model.instances).toHaveLength(1);
            expect(Model.instances[0].amount).toBe(20);
        }
    });

    test("pays REWARDS_FIRST_TRANSACTION_AMOUNT when it is a positive number", async () => {
        process.env.REWARDS_FIRST_TRANSACTION_AMOUNT = "25";

        const result = await rewardFirstTransaction(body, authUser);

        expect(result.success).toBe(true);
        expect(result.reward.amount).toBe(25);
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(25, "SoLanaAddress111");
        expect(Model.instances[0].amount).toBe(25);
    });

    test("keeps 20 ZNS when the amount is blank or not positive", async () => {
        for (const value of ["", "0", "-5", "nope"]) {
            process.env.REWARDS_FIRST_TRANSACTION_AMOUNT = value;

            const result = await rewardFirstTransaction(body, authUser);

            expect(result.reward.amount).toBe(20);
            expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(20, "SoLanaAddress111");
        }
    });

    test("explicit false returns HTTP 200 with amount 0 and does not pay or record a payout", async () => {
        const ctxFor = () => ({ request: { body }, state: { user: authUser } });

        for (const value of ["false", "0", "no"]) {
            process.env.REWARDS_FIRST_TRANSACTION_ENABLED = value;

            jest.clearAllMocks();
            Model.instances = [];
            const ctx = ctxFor();

            await Controller.firstTransactionReward(ctx);

            expect(ctx.status).toBe(200);
            expect(ctx.body.success).toBe(true);
            expect(ctx.body.reward).toMatchObject({ amount: 0, rewardType: "first_transaction" });
            expect(ctx.body.tokenTransfer).toBeNull();
            expect(Object.keys(ctx.body).sort()).toEqual(
                ["ipfsHash", "message", "reward", "success", "timestamp", "tokenTransfer", "tokenTransferStatus"].sort()
            );
            expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
            expect(IPFS.pinFile).not.toHaveBeenCalled();
            expect(IPFS.filter).not.toHaveBeenCalled();
            expect(Model.findOne).not.toHaveBeenCalled();
            expect(Model.instances).toHaveLength(0);
            expect(TagsModule.decryptTag).not.toHaveBeenCalled();
            expect(Session.findById).not.toHaveBeenCalled();
        }
    });

    test("pays only after the stored verified name matches and an on-chain send exists", async () => {
        const result = await rewardFirstTransaction(body, authUser);

        expect(result.success).toBe(true);
        expect(result.reward.amount).toBe(20);
        expect(TagsModule.decryptTag).toHaveBeenCalledWith(
            expect.objectContaining({ tagName: "owner", domain: "zelf", faceBase64: "face-ok" }),
            authUser
        );
        expect(ZNSTransactionDetector.hasSentZNSTokens).toHaveBeenCalledWith("SoLanaAddress111", expect.any(Object));
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(20, "SoLanaAddress111");
    });

    test("rejects a client-supplied name that is not the verified tag", async () => {
        await expect(rewardFirstTransaction({ ...body, tagName: "other" }, authUser)).rejects.toMatchObject({
            code: "ERR_SESSION_OWNER_MISMATCH",
            status: 403,
        });
        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
        expect(TagsModule.decryptTag).not.toHaveBeenCalled();
    });

    test("rejects a session that has no verified tag", async () => {
        Session.findById.mockImplementation(() => ({ lean: async () => ({ status: "active", verifiedTagName: null }) }));

        await expect(rewardFirstTransaction(body, authUser)).rejects.toMatchObject({
            code: "ERR_IDENTITY_VERIFICATION_REQUIRED",
        });
        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
    });

    test("does not pay when the wallet has no on-chain ZNS send", async () => {
        ZNSTransactionDetector.hasSentZNSTokens.mockResolvedValue({ hasSent: false });

        const result = await rewardFirstTransaction(body, authUser);

        expect(result.success).toBe(false);
        expect(result.eligible).toBe(false);
        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
    });

    test("rejects a denylisted wallet before a record or transfer", async () => {
        const previous = process.env.ZNS_PAYOUT_DENYLIST;
        process.env.ZNS_PAYOUT_DENYLIST = "SoLanaAddress111";

        try {
            await expect(rewardFirstTransaction(body, authUser)).rejects.toMatchObject({
                message: "403:PAYOUT_ADDRESS_BLOCKED",
                status: 403,
                code: "PAYOUT_ADDRESS_BLOCKED",
            });
            expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
            expect(IPFS.pinFile).not.toHaveBeenCalled();
        } finally {
            if (previous === undefined) delete process.env.ZNS_PAYOUT_DENYLIST;
            else process.env.ZNS_PAYOUT_DENYLIST = previous;
        }
    });

    test("stays one-time per name", async () => {
        IPFS.filter.mockResolvedValue([{ publicData: { amount: "12" } }]);

        const result = await rewardFirstTransaction(body, authUser);

        expect(result.alreadyClaimed).toBe(true);
        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
    });
});
