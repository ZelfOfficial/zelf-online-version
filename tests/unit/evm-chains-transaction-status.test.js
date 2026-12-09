const mockPost = jest.fn();

jest.mock("axios", () => {
    const actual = jest.requireActual("axios");
    const instance = { get: jest.fn(), post: (...args) => mockPost(...args), defaults: { headers: { common: {} } } };
    return { ...actual, create: jest.fn(() => instance), get: jest.fn(), post: jest.fn() };
});

jest.mock("../../Repositories/binance/modules/binance.module", () => ({
    getTickerPrice: jest.fn(async () => ({ price: "2000" })),
}));

jest.mock("../../Repositories/etherscan/modules/ethereum-address-holdings.util", () => ({
    buildNativeEthHoldingRow: jest.fn(),
    getEthereumPortfolioViaAlchemy: jest.fn(),
    getEthereumPortfolioViaEthplorer: jest.fn(),
    isAlchemyEthereumConfigured: jest.fn(() => false),
    sumFiatBalance: jest.fn(),
}));

const axios = require("axios");
const { getTickerPrice } = require("../../Repositories/binance/modules/binance.module");

const HASH = `0x${"b2".repeat(32)}`;

const nodeAnswers = (overrides = {}) => {
    const answers = {
        eth_getTransactionByHash: { from: "0xaaaa", to: "0xbbbb", value: "0x0", input: "0x", nonce: "0x1", transactionIndex: "0x0", gasPrice: "0x1" },
        eth_getTransactionReceipt: { blockNumber: "0x10", status: "0x1", gasUsed: "0x5208", effectiveGasPrice: "0x1" },
        eth_getBlockByNumber: { timestamp: "0x6570f000" },
        eth_blockNumber: "0x11",
        ...overrides,
    };
    mockPost.mockImplementation(async (_url, body) => ({ data: { result: answers[body.method] ?? null } }));
};

const modules = {
    optimism: () => require("../../Repositories/optimism/modules/optimism-scrapping.module"),
    arbitrum: () => require("../../Repositories/arbitrum/modules/arbitrum-scrapping.module"),
    base: () => require("../../Repositories/base/modules/base-scrapping.module"),
};

describe.each(Object.keys(modules))("%s getTransactionStatus", (chain) => {
    beforeEach(() => {
        jest.clearAllMocks();
        getTickerPrice.mockResolvedValue({ price: "2000" });
    });

    it("answers from the node and never calls OKLink", async () => {
        nodeAnswers();

        const result = await modules[chain]().getTransactionStatus({ id: HASH });

        expect(result).toMatchObject({ network: chain, symbol: "ETH", status: "success", hash: HASH, block: "16" });
        expect(axios.get).not.toHaveBeenCalled();
    });

    it("keeps the legacy not-found payload and adds an UPPER_SNAKE code", async () => {
        nodeAnswers({ eth_getTransactionByHash: null });

        const result = await modules[chain]().getTransactionStatus({ id: HASH });

        expect(result).toEqual({ error: "Transaction not found", code: "TRANSACTION_NOT_FOUND" });
    });

    it("still answers when the price lookup fails", async () => {
        nodeAnswers();
        getTickerPrice.mockRejectedValue(new Error("451"));

        const result = await modules[chain]().getTransactionStatus({ id: HASH });

        expect(result.status).toBe("success");
        expect(result.fiatAmount).toBe(0);
    });

    it("reports an upstream failure with a code", async () => {
        mockPost.mockRejectedValue(new Error("node down"));

        const result = await modules[chain]().getTransactionStatus({ id: HASH });

        expect(result).toEqual({ error: "Failed to fetch transaction status", code: "TRANSACTION_STATUS_UNAVAILABLE" });
    });
});

describe("ethereum getTransactionStatusV2", () => {
    const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
    const pad = (address) => `0x${"0".repeat(24)}${address.slice(2)}`;
    const SENDER = `0x${"1".repeat(40)}`;
    const ROUTER = `0x${"2".repeat(40)}`;
    const TOKEN = `0x${"3".repeat(40)}`;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.ETH_MAINNET_RPC_URL = "https://eth-node.invalid";
        getTickerPrice.mockResolvedValue({ price: "2000" });
    });

    it("reads a plain transfer from the node without OKLink", async () => {
        nodeAnswers({
            eth_getTransactionByHash: { from: SENDER, to: ROUTER, value: "0xde0b6b3a7640000", input: "0x", gasPrice: "0x3b9aca00" },
        });
        const { getTransactionStatusV2 } = require("../../Repositories/etherscan/modules/etherscan-scrapping.module");

        const result = await getTransactionStatusV2({ id: HASH });

        expect(result).toMatchObject({ type: "transfer", status: "Success", amount: "1", block: 16, hash: HASH, assetPrice: "2000" });
        expect(axios.get).not.toHaveBeenCalled();
    });

    it("adds the token received back for a swap", async () => {
        mockPost.mockImplementation(async (_url, body) => {
            const answers = {
                eth_getTransactionByHash: { from: SENDER, to: ROUTER, value: "0x0", input: "0x3593564c", gasPrice: "0x1" },
                eth_getTransactionReceipt: {
                    blockNumber: "0x10",
                    status: "0x1",
                    gasUsed: "0x5208",
                    effectiveGasPrice: "0x1",
                    logs: [{ address: TOKEN, topics: [TRANSFER_TOPIC, pad(ROUTER), pad(SENDER)], data: "0x1e8480" }],
                },
                eth_getBlockByNumber: { timestamp: "0x6570f000" },
                eth_blockNumber: "0x11",
                eth_call: body.params[0].data === "0x313ce567" ? `0x${"0".repeat(63)}6` : `0x${"0".repeat(62)}20${"0".repeat(0)}`,
            };
            if (body.method === "eth_call" && body.params[0].data === "0x95d89b41") {
                const text = Buffer.from("USDC").toString("hex").padEnd(64, "0");
                return { data: { result: `0x${text}` } };
            }
            return { data: { result: answers[body.method] ?? null } };
        });
        const { getTransactionStatusV2 } = require("../../Repositories/etherscan/modules/etherscan-scrapping.module");

        const result = await getTransactionStatusV2({ id: HASH });

        expect(result).toMatchObject({ type: "swap", swapAmount: "2", swapSymbol: "USDC", swapContractAddress: TOKEN });
    });

    it("returns null for an unknown transaction", async () => {
        nodeAnswers({ eth_getTransactionByHash: null });
        const { getTransactionStatusV2 } = require("../../Repositories/etherscan/modules/etherscan-scrapping.module");

        expect(await getTransactionStatusV2({ id: HASH })).toBeNull();
    });
});
