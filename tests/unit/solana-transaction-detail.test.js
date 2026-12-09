jest.mock("../../Repositories/Solana/modules/solscan", () => ({}));

jest.mock("../../Repositories/Solana/modules/oklink", () => ({
    getTransaction: jest.fn(async () => null),
}));

jest.mock("../../Repositories/Solana/modules/solana-source-a-rpc.module", () => ({
    getParsedTransaction: jest.fn(),
}));

jest.mock("../../Repositories/binance/modules/binance.module", () => ({
    getTickerPrice: jest.fn(async () => ({ price: "100" })),
}));

const oklink = require("../../Repositories/Solana/modules/oklink");
const solanaSourceA = require("../../Repositories/Solana/modules/solana-source-a-rpc.module");
const { getTickerPrice } = require("../../Repositories/binance/modules/binance.module");
const { getTransaction } = require("../../Repositories/Solana/modules/solana-scrapping.module");

const SENDER = "SenderWallet1111111111111111111111111111111";
const RECEIVER = "ReceiverWallet111111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const solTransfer = (err = null) => ({
    slot: 479443738,
    blockTime: 1796829401,
    meta: {
        err,
        status: err ? { Err: err } : { Ok: null },
        fee: 5000,
        preBalances: [2_000_005_000, 0, 1],
        postBalances: [1_500_000_000, 500_000_000, 1],
        preTokenBalances: [],
        postTokenBalances: [],
    },
    transaction: {
        message: {
            accountKeys: [{ pubkey: SENDER }, { pubkey: RECEIVER }, { pubkey: "11111111111111111111111111111111" }],
            instructions: [],
        },
    },
});

describe("solana-scrapping getTransaction", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        oklink.getTransaction.mockResolvedValue(null);
        getTickerPrice.mockResolvedValue({ price: "100" });
    });

    it("builds the detail from the node when OKLink is rejected", async () => {
        solanaSourceA.getParsedTransaction.mockResolvedValue(solTransfer());

        const result = await getTransaction({ id: "sig" });

        expect(result).toMatchObject({
            hash: "sig",
            status: "Success",
            amount: 0.5,
            symbol: "SOL",
            from: SENDER,
            to: RECEIVER,
            fiatAmount: 50,
            transactionFee: "0.000005",
            block: "479443738",
            timestamp: "1796829401",
            transactionType: "transfer",
            tokensTransferred: [],
        });
    });

    it("keeps OKLink presentation data when it answers", async () => {
        solanaSourceA.getParsedTransaction.mockResolvedValue(solTransfer());
        oklink.getTransaction.mockResolvedValue([{ lamports: 0.5, symbol: "SOL", from: SENDER, to: RECEIVER, logoUrl: "logo" }]);

        const result = await getTransaction({ id: "sig" });

        expect(result.image).toBe("logo");
        expect(result.amount).toBe(0.5);
    });

    it("reports a token transfer from the parsed balances", async () => {
        const tx = solTransfer();
        tx.meta.preBalances = [1_000_005_000, 0, 1];
        tx.meta.postBalances = [1_000_000_000, 0, 1];
        tx.meta.preTokenBalances = [{ owner: SENDER, mint: USDC, uiTokenAmount: { uiAmountString: "10" } }];
        tx.meta.postTokenBalances = [
            { owner: SENDER, mint: USDC, uiTokenAmount: { uiAmountString: "7" } },
            { owner: RECEIVER, mint: USDC, uiTokenAmount: { uiAmountString: "3" } },
        ];
        solanaSourceA.getParsedTransaction.mockResolvedValue(tx);

        const result = await getTransaction({ id: "sig" });

        expect(result.amount).toBe(3);
        expect(result.symbol).toBe("USDC");
        expect(result.fiatAmount).toBe(0);
        expect(result.to).toBe(RECEIVER);
        expect(result.tokensTransferred).toHaveLength(1);
        expect(result.tokensTransferred[0]).toMatchObject({ amount: "3", symbol: "USDC", to: RECEIVER });
    });

    it("marks failed transactions", async () => {
        solanaSourceA.getParsedTransaction.mockResolvedValue(solTransfer({ InstructionError: [0, "Custom"] }));

        const result = await getTransaction({ id: "sig" });

        expect(result.status).toBe("Failed");
    });

    it("still answers when the SOL price is unavailable", async () => {
        solanaSourceA.getParsedTransaction.mockResolvedValue(solTransfer());
        getTickerPrice.mockRejectedValue(new Error("451"));

        const result = await getTransaction({ id: "sig" });

        expect(result.status).toBe("Success");
        expect(result.fiatAmount).toBe(0);
    });

    it("returns 404 while the node does not know the transaction", async () => {
        solanaSourceA.getParsedTransaction.mockResolvedValue(null);

        await expect(getTransaction({ id: "sig" })).rejects.toMatchObject({
            message: "SOLANA_TRANSACTION_NOT_FOUND",
            status: 404,
        });
    });

    it("returns 502 when the node fails", async () => {
        solanaSourceA.getParsedTransaction.mockRejectedValue(new Error("timeout"));

        await expect(getTransaction({ id: "sig" })).rejects.toMatchObject({
            message: "SOLANA_TRANSACTION_UNAVAILABLE",
            status: 502,
        });
        expect(oklink.getTransaction).not.toHaveBeenCalled();
    });
});
