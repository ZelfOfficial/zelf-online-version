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
    giveTokensAfterPurchase: jest.fn(async () => "sig-social"),
}));

jest.mock("../../Repositories/ZelfNameService/modules/zns-search.module", () => ({
    searchZelfName: jest.fn(),
}));

jest.mock("../../Repositories/ZelfNameService/modules/zns-transaction-detector.module", () => ({
    hasSentZNSTokens: jest.fn(),
}));

jest.mock("../../Core/ipfs", () => ({
    filter: jest.fn(async () => []),
    pinFile: jest.fn(async () => ({ IpfsHash: "cid-social" })),
    unPinFiles: jest.fn(),
    retrieve: jest.fn(),
}));

jest.mock("../../Repositories/Rewards/models/rewards.model", () => {
    function Reward(doc) {
        Object.assign(this, doc);
        this._id = "mongo-social-id";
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
const IPFS = require("../../Core/ipfs");
const Model = require("../../Repositories/Rewards/models/rewards.model");
const Session = require("../../Repositories/Session/models/session.model");
const { rewardSocialTask } = require("../../Repositories/Rewards/modules/rewards.module");
const Controller = require("../../Repositories/Rewards/controllers/rewards.controller");

const authUser = { session: "session-1", domain: "zelf" };
const body = { tagName: "owner", domain: "zelf", faceBase64: "face-ok" };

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

const enableSocialTasks = (value = "true") => {
    process.env.REWARDS_SOCIAL_TASKS_ENABLED = value;
};

beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.REWARDS_SOCIAL_TASKS_ENABLED;
    delete process.env.REWARDS_SOCIAL_TASK_AMOUNT;
    Model.instances = [];
    jest.spyOn(console, "error").mockImplementation(() => {});
    Session.findById.mockImplementation(() => ({ lean: async () => verifiedSession() }));
    TagsSearchModule.searchTag.mockResolvedValue({ tagObject });
    TagsModule.decryptTag.mockResolvedValue({});
    IPFS.filter.mockResolvedValue([]);
    IPFS.pinFile.mockResolvedValue({ IpfsHash: "cid-social" });
    Model.findOne.mockResolvedValue(null);
    ZNSTokenModule.giveTokensAfterPurchase.mockResolvedValue("sig-social");
});

afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.REWARDS_SOCIAL_TASKS_ENABLED;
    delete process.env.REWARDS_SOCIAL_TASK_AMOUNT;
});

describe("social task rewards", () => {
    test("stays off by default and does not pay or mark the task claimed", async () => {
        const offValues = [undefined, "", "false", "0", "no", "later"];

        for (const value of offValues) {
            if (value === undefined) delete process.env.REWARDS_SOCIAL_TASKS_ENABLED;
            else process.env.REWARDS_SOCIAL_TASKS_ENABLED = value;

            const ctx = { request: { body: { ...body, task: "twitter" } }, state: { user: authUser } };

            await Controller.socialTaskReward(ctx);

            expect(ctx.status).toBe(200);
            expect(ctx.body.success).toBe(true);
            expect(ctx.body.enabled).toBe(false);
            expect(ctx.body.status).toBe("COMING_SOON");
            expect(ctx.body.message).toBe("Social task rewards are coming soon");
            expect(ctx.body.reward).toMatchObject({
                amount: 0,
                currency: "ZNS",
                rewardType: "social_x",
                task: "x",
            });
            expect(ctx.body.tokenTransfer).toBeNull();
            expect(ctx.body.tokenTransferStatus).toBe("success");
            expect(ctx.body.ipfsHash).toBeNull();
            expect(ctx.body.alreadyClaimed).toBeUndefined();
            expect(Object.keys(ctx.body).sort()).toEqual(
                ["enabled", "ipfsHash", "message", "reward", "status", "success", "timestamp", "tokenTransfer", "tokenTransferStatus"].sort()
            );
        }

        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
        expect(IPFS.pinFile).not.toHaveBeenCalled();
        expect(IPFS.filter).not.toHaveBeenCalled();
        expect(Model.findOne).not.toHaveBeenCalled();
        expect(Model.instances).toHaveLength(0);
        expect(Session.findById).not.toHaveBeenCalled();
        expect(TagsModule.decryptTag).not.toHaveBeenCalled();
        expect(TagsSearchModule.searchTag).not.toHaveBeenCalled();

        enableSocialTasks("true");

        const paid = { request: { body: { ...body, task: "discord" } }, state: { user: authUser } };

        await Controller.socialTaskReward(paid);

        expect(paid.status).toBe(200);
        expect(paid.body.success).toBe(true);
        expect(paid.body.enabled).toBeUndefined();
        expect(paid.body.status).toBeUndefined();
        expect(paid.body.reward.amount).toBe(20);
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledTimes(1);
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(20, "SoLanaAddress111");
        expect(Model.instances).toHaveLength(1);
        expect(Model.instances[0].status).toBe("claimed");
    });

    test("pays 20 ZNS once when the flag is true, 1, or yes", async () => {
        for (const value of ["true", "1", "yes", " YES "]) {
            enableSocialTasks(value);
            jest.clearAllMocks();
            Model.instances = [];
            Session.findById.mockImplementation(() => ({ lean: async () => verifiedSession() }));
            TagsSearchModule.searchTag.mockResolvedValue({ tagObject });
            TagsModule.decryptTag.mockResolvedValue({});
            IPFS.filter.mockResolvedValue([]);
            IPFS.pinFile.mockResolvedValue({ IpfsHash: "cid-social" });
            Model.findOne.mockResolvedValue(null);
            ZNSTokenModule.giveTokensAfterPurchase.mockResolvedValue("sig-social");

            const ctx = { request: { body: { ...body, task: "telegram" } }, state: { user: authUser } };

            await Controller.socialTaskReward(ctx);

            expect(ctx.status).toBe(200);
            expect(ctx.body.success).toBe(true);
            expect(ctx.body.reward).toMatchObject({ amount: 20, currency: "ZNS", task: "telegram" });
            expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledTimes(1);
            expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(20, "SoLanaAddress111");

            IPFS.filter.mockImplementation(async (key) => (key === "social_task_telegram" ? [{ publicData: { amount: "20" } }] : []));

            const second = await rewardSocialTask({ ...body, task: "telegram" }, authUser);

            expect(second.alreadyClaimed).toBe(true);
            expect(second.reward.amount).toBe(20);
            expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledTimes(1);
        }
    });

    test("discord, telegram, and x each pay 20 ZNS once", async () => {
        enableSocialTasks();

        for (const task of ["discord", "telegram", "x"]) {
            const ctx = { request: { body: { ...body, task } }, state: { user: authUser } };

            await Controller.socialTaskReward(ctx);

            expect(ctx.status).toBe(200);
            expect(ctx.body.success).toBe(true);
            expect(ctx.body.reward).toMatchObject({ amount: 20, currency: "ZNS", task });
        }

        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledTimes(3);
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(20, "SoLanaAddress111");
        expect(IPFS.pinFile.mock.calls.map((call) => call[3])).toEqual([
            expect.objectContaining({ social_task_discord: "owner.zelf", amount: "20" }),
            expect.objectContaining({ social_task_telegram: "owner.zelf", amount: "20" }),
            expect.objectContaining({ social_task_x: "owner.zelf", amount: "20" }),
        ]);
    });

    test("treats twitter as the same one-time X claim", async () => {
        enableSocialTasks();

        const first = await rewardSocialTask({ ...body, task: "twitter" }, authUser);

        expect(first.success).toBe(true);
        expect(first.reward).toMatchObject({ amount: 20, task: "x" });
        expect(IPFS.pinFile.mock.calls[0][3]).toEqual(expect.objectContaining({ social_task_x: "owner.zelf" }));

        IPFS.filter.mockImplementation(async (key) => (key === "social_task_x" ? [{ publicData: { amount: "20" } }] : []));

        const second = await rewardSocialTask({ ...body, task: "x" }, authUser);

        expect(second.alreadyClaimed).toBe(true);
        expect(second.reward.amount).toBe(20);
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledTimes(1);
    });

    test("does not pay a task that already has a receipt", async () => {
        enableSocialTasks();
        IPFS.filter.mockImplementation(async (key) => (key === "social_task_discord" ? [{ publicData: { amount: "20" } }] : []));

        const claimed = await rewardSocialTask({ ...body, task: "discord" }, authUser);
        const telegram = await rewardSocialTask({ ...body, task: "telegram" }, authUser);

        expect(claimed.alreadyClaimed).toBe(true);
        expect(telegram.reward.amount).toBe(20);
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledTimes(1);
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(20, "SoLanaAddress111");
    });

    test("does not pay when the stored claim is already settled", async () => {
        enableSocialTasks();
        Model.findOne.mockResolvedValue({ status: "claimed", amount: 20, payload: { payoutConfirmed: true } });

        const result = await rewardSocialTask({ ...body, task: "telegram" }, authUser);

        expect(result.alreadyClaimed).toBe(true);
        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
        expect(IPFS.pinFile).not.toHaveBeenCalled();
        expect(Model.instances).toHaveLength(0);
    });

    test("uses REWARDS_SOCIAL_TASK_AMOUNT for every task", async () => {
        enableSocialTasks();
        process.env.REWARDS_SOCIAL_TASK_AMOUNT = "25";

        const result = await rewardSocialTask({ ...body, task: "discord" }, authUser);

        expect(result.reward.amount).toBe(25);
        expect(ZNSTokenModule.giveTokensAfterPurchase).toHaveBeenCalledWith(25, "SoLanaAddress111");
    });

    test("rejects an unknown task before any lookup or payout", async () => {
        enableSocialTasks();

        await expect(rewardSocialTask({ ...body, task: "linkedin" }, authUser)).rejects.toMatchObject({
            status: 400,
            code: "SOCIAL_TASK_INVALID",
            clientCode: "SOCIAL_TASK_INVALID",
        });
        expect(Session.findById).not.toHaveBeenCalled();
        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
    });

    test("rejects a client-supplied name that is not the verified tag", async () => {
        enableSocialTasks();

        await expect(rewardSocialTask({ ...body, task: "discord", tagName: "other" }, authUser)).rejects.toMatchObject({
            code: "ERR_SESSION_OWNER_MISMATCH",
            status: 403,
        });
        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
        expect(IPFS.pinFile).not.toHaveBeenCalled();
    });

    test("rejects a denylisted wallet before a record or transfer", async () => {
        enableSocialTasks();
        const previous = process.env.ZNS_PAYOUT_DENYLIST;
        process.env.ZNS_PAYOUT_DENYLIST = "SoLanaAddress111";

        try {
            await expect(rewardSocialTask({ ...body, task: "x" }, authUser)).rejects.toMatchObject({
                message: "403:PAYOUT_ADDRESS_BLOCKED",
                status: 403,
                code: "PAYOUT_ADDRESS_BLOCKED",
            });
            expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
            expect(IPFS.pinFile).not.toHaveBeenCalled();
            expect(Model.instances).toHaveLength(0);
        } finally {
            if (previous === undefined) delete process.env.ZNS_PAYOUT_DENYLIST;
            else process.env.ZNS_PAYOUT_DENYLIST = previous;
        }
    });

    test("a failed payout does not store a claim", async () => {
        enableSocialTasks();
        ZNSTokenModule.giveTokensAfterPurchase.mockRejectedValue(new Error("rpc down"));

        await expect(rewardSocialTask({ ...body, task: "discord" }, authUser)).rejects.toMatchObject({
            status: 502,
            code: "SOCIAL_TASK_PAYOUT_FAILED",
        });
        expect(IPFS.pinFile).not.toHaveBeenCalled();
        expect(Model.instances).toHaveLength(1);
        expect(Model.instances[0].status).toBe("failed");
    });

    test("a fresh in-progress claim is not paid twice", async () => {
        enableSocialTasks();
        Model.findOne.mockResolvedValue({
            status: "processing",
            amount: 20,
            payload: { lockedAt: new Date().toISOString() },
            save: jest.fn(async () => {}),
        });

        await expect(rewardSocialTask({ ...body, task: "telegram" }, authUser)).rejects.toMatchObject({
            status: 409,
            code: "SOCIAL_TASK_CLAIM_IN_PROGRESS",
        });
        expect(ZNSTokenModule.giveTokensAfterPurchase).not.toHaveBeenCalled();
    });
});
