jest.mock("../../Repositories/tron/modules/tron-client", () => ({
    ...jest.requireActual("../../Repositories/tron/modules/tron-client"),
    tronGet: jest.fn(),
    tronPost: jest.fn(),
}));
jest.mock("../../Repositories/tron/modules/tron-price.util", () => ({
    getTronPrices: jest.fn(async () => (symbol) => ({ TRX: "0.25", USDT: "1" }[symbol] || "0")),
}));

const { tronError, tronGet, tronPost } = require("../../Repositories/tron/modules/tron-client");
const Tron = require("../../Repositories/tron/modules/tron-scrapping.module");

const WALLET = "TPduHHvTDc2zKFScm6twS19KLGvCpCwvES";
const WALLET_HEX = "4195eb10d16750fa89b2fba2fc038ac429acd1a78a";
const FRIEND = "TB21rtGtCxskFGGRnfgE5ZoVC4aDG6QRNU";
const FRIEND_HEX = "410b8012dd176d6aed7e54a8984cec4959ad7187e4";
const LOOKALIKE_HEX = "4128cd830ced20732743baeb3fb4b92f4f84278f72";
const USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_HEX = "41a614f803b6fd780986a42c78ec9c7f77e6ded13c";
const FAKE_USDT = "TFczxzPhnThNSqr5by4W8TVTDhcrSaCaL3";

const hash = (n) => String(n).padStart(64, "0");
const word = (hex) => hex.padStart(64, "0");
const transferData = (toHex, value) => `a9059cbb${word(toHex.slice(2))}${word(BigInt(value).toString(16))}`;

const transaction = (n, type, value, { ret = "SUCCESS", fee = 0, at = n * 1000 } = {}) => ({
    txID: hash(n),
    blockNumber: 1000 + n,
    block_timestamp: at,
    ret: [{ contractRet: ret, fee }],
    raw_data: { contract: [{ type, parameter: { value } }] },
});
const trc20 = (n, { from = FRIEND, to = WALLET, value = "5000000", contract = USDT, type = "Transfer", at = n * 1000 } = {}) => ({
    transaction_id: hash(n),
    block_timestamp: at,
    from,
    to,
    value,
    type,
    token_info: { address: contract, symbol: "USDT", decimals: 6, name: "Tether USD" },
});

const answer = ({ account = null, tokenBalances = [], transactions = [], transfers = [] } = {}) =>
    tronGet.mockImplementation(async (path) => {
        if (path.endsWith("/trc20/balance")) return { data: tokenBalances };
        if (path.endsWith("/transactions/trc20")) return { data: transfers };
        if (path.endsWith("/transactions")) return { data: transactions };
        return { data: account ? [account] : [] };
    });

beforeEach(() => {
    tronGet.mockReset();
    tronPost.mockReset();
});

describe("Tron balances", () => {
    it("shows the USDT of an address that never received TRX", async () => {
        answer({ tokenBalances: [{ [USDT]: "623220000" }], transfers: [trc20(1, { value: "623220000" })] });

        const result = await Tron.getAddress({ address: FRIEND });

        expect(result.activated).toBe(false);
        expect(result.balance).toBe("0");
        expect(result.fiatBalance).toBe(623.22);
        expect(result.tokenHoldings.tokens.map((token) => [token.symbol, token.amount])).toEqual([
            ["TRX", "0"],
            ["USDT", "623.22"],
        ]);
    });

    it("adds TRX and known tokens, and leaves out unknown contracts and empty balances", async () => {
        answer({ account: { balance: 4000001, trc20: [{ [FAKE_USDT]: "999000000" }, { [USDT]: "2500000" }, { TCFLL5dx5ZJdKnWuesXxi1VPwjLVmWZZy9: "0" }] } });

        const result = await Tron.getAddress({ address: WALLET });

        expect(result.activated).toBe(true);
        expect(result.balance).toBe("4.000001");
        expect(result.account).toEqual({ asset: "TRX", fiatBalance: 1, price: "0.25" });
        expect(result.fiatBalance).toBe(3.5);
        expect(result.tokenHoldings.tokens.map((token) => token.symbol)).toEqual(["TRX", "USDT"]);
        expect(tronGet.mock.calls.map(([path]) => path)).not.toContain(`/v1/accounts/${WALLET}/trc20/balance`);
    });

    it("fails instead of answering zero when the balance cannot be read", async () => {
        tronGet.mockRejectedValue(tronError("tron_balance_unavailable", 503));
        await expect(Tron.getAddress({ address: WALLET })).rejects.toMatchObject({ status: 503, message: "tron_balance_unavailable" });
    });

    it("keeps the balance when only the history fails, and says so", async () => {
        tronGet.mockImplementation(async (path) => {
            if (path.includes("/transactions")) throw tronError("tron_transactions_unavailable", 502);
            return { data: [{ balance: 1000000 }] };
        });
        const result = await Tron.getAddress({ address: WALLET });
        expect(result).toMatchObject({ balance: "1", transactions: [], transactionsUnavailable: true });
    });

    it("refuses a mistyped address before calling the provider", async () => {
        await expect(Tron.getAddress({ address: `${WALLET.slice(0, -1)}T` })).rejects.toMatchObject({ status: 400 });
        expect(tronGet).not.toHaveBeenCalled();
    });
});

describe("Tron history", () => {
    const history = async (data, query = { page: "0", show: "10" }) => {
        answer(data);
        return (await Tron.getTransactions({ address: WALLET }, query)).transactions;
    };

    it("shows a token payment once, with the fee of the signed transaction", async () => {
        const rows = await history({
            transactions: [
                transaction(9, "TriggerSmartContract", { owner_address: WALLET_HEX, contract_address: USDT_HEX, data: transferData(FRIEND_HEX, 623220000) }, { fee: 1735800 }),
            ],
            transfers: [trc20(9, { from: WALLET, to: FRIEND, value: "623220000" })],
        });

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ amount: "623.22", asset: "USDT", traffic: "OUT", from: WALLET, to: FRIEND, txnFee: "1.7358", status: "success", block: "1009" });
    });

    it("shows a payment that failed, and what it cost", async () => {
        const rows = await history({
            transactions: [
                transaction(
                    3,
                    "TriggerSmartContract",
                    { owner_address: WALLET_HEX, contract_address: USDT_HEX, data: transferData(FRIEND_HEX, 5000000) },
                    { ret: "OUT_OF_ENERGY", fee: 6428500 }
                ),
            ],
        });
        expect(rows).toEqual([expect.objectContaining({ status: "failed", amount: "5", asset: "USDT", to: FRIEND, txnFee: "6.4285" })]);
    });

    it("merges TRX and tokens by date and never charges the receiver for the fee", async () => {
        const rows = await history({
            transactions: [
                transaction(4, "TransferContract", { owner_address: FRIEND_HEX, to_address: WALLET_HEX, amount: 48000 }, { fee: 1100000 }),
                transaction(2, "TransferContract", { owner_address: WALLET_HEX, to_address: FRIEND_HEX, amount: 1500000 }, { fee: 1100000 }),
            ],
            transfers: [trc20(3)],
        });
        expect(rows.map((row) => [row.traffic, row.amount, row.asset, row.txnFee])).toEqual([
            ["IN", "0.048", "TRX", "0"],
            ["IN", "5", "USDT", "0"],
            ["OUT", "1.5", "TRX", "1.1"],
        ]);
    });

    it("leaves out planted entries: dust, zero-value transfers, fake tokens and approvals", async () => {
        const rows = await history({
            transactions: [
                transaction(1, "TransferContract", { owner_address: LOOKALIKE_HEX, to_address: WALLET_HEX, amount: 1 }),
                transaction(2, "VoteWitnessContract", { owner_address: LOOKALIKE_HEX, votes: [{ vote_address: WALLET_HEX }] }),
            ],
            transfers: [trc20(3, { from: WALLET, to: FRIEND, value: "0" }), trc20(4, { contract: FAKE_USDT }), trc20(5, { type: "Approval" })],
        });
        expect(rows).toEqual([]);
    });

    it("pages over the merged list", async () => {
        const transfers = [6, 5, 4, 3, 2, 1].map((n) => trc20(n));
        expect((await history({ transfers }, { page: "1", show: "2" })).map((row) => row.hash)).toEqual([hash(4), hash(3)]);
        expect(tronGet.mock.calls.find(([path]) => path.endsWith("/trc20"))[1].params.limit).toBe(12);
    });
});

describe("Tron transaction detail", () => {
    it("reads the token, the recipient and the real fee", async () => {
        const value = { owner_address: WALLET_HEX, contract_address: USDT_HEX, data: transferData(FRIEND_HEX, 623220000) };
        tronPost.mockImplementation(async (path) =>
            path.endsWith("gettransactionbyid")
                ? transaction(7, "TriggerSmartContract", value)
                : {
                      blockNumber: 89242158,
                      blockTimeStamp: 1798401555000,
                      fee: 1735800,
                      receipt: { energy_usage_total: 130285 },
                      log: [
                          {
                              address: USDT_HEX.slice(2),
                              topics: ["ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", word(WALLET_HEX.slice(2)), word(FRIEND_HEX.slice(2))],
                              data: word(BigInt(623220000).toString(16)),
                          },
                      ],
                  }
        );

        const detail = await Tron.getTransactionStatus({ id: hash(7) });

        expect(detail).toMatchObject({
            status: "success",
            block: "89242158",
            timestamp: "1798401555",
            from: WALLET,
            to: FRIEND,
            amount: "623.22",
            symbol: "USDT",
            transactionFee: "1.7358",
            energy: "130285",
        });
        expect(detail.tokensTransferred).toEqual([expect.objectContaining({ amount: "623.22", symbol: "USDT", from: WALLET, to: FRIEND })]);
    });

    it("is pending until a block includes it, and 404 when the network does not know it", async () => {
        const sent = transaction(8, "TransferContract", { owner_address: WALLET_HEX, to_address: FRIEND_HEX, amount: 1000000 });
        tronPost.mockImplementation(async (path) => (path.endsWith("gettransactionbyid") ? sent : {}));
        await expect(Tron.getTransactionStatus({ id: hash(8) })).resolves.toMatchObject({ status: "pending", block: "", amount: "1" });

        tronPost.mockResolvedValue({});
        await expect(Tron.getTransactionStatus({ id: hash(8) })).rejects.toMatchObject({ status: 404 });
        await expect(Tron.getTransactionStatus({ id: "0x12" })).rejects.toMatchObject({ status: 400 });
    });
});

describe("Tron fees", () => {
    it("reports what the network charges now", async () => {
        tronGet.mockResolvedValue({
            chainParameter: [
                { key: "getEnergyFee", value: 100 },
                { key: "getTransactionFee", value: 1000 },
                { key: "getFreeNetLimit", value: 600 },
                { key: "getCreateNewAccountFeeInSystemContract", value: 1000000 },
            ],
        });
        await expect(Tron.getGasTracker()).resolves.toEqual({
            unit: "sun",
            energyPrice: "100",
            bandwidthPrice: "1000",
            freeBandwidthPerDay: "600",
            accountActivationFee: "1000000",
        });
    });
});
