const { buildEvmTransactionDetail, makeRpcCall, formatUnits } = require("../../Repositories/etherscan/modules/evm-rpc-transaction.util");

const HASH = `0x${"a1".repeat(32)}`;

const makeNode = (overrides = {}) => {
    const responses = {
        eth_getTransactionByHash: {
            from: "0x1111111111111111111111111111111111111111",
            to: "0x2222222222222222222222222222222222222222",
            value: "0xde0b6b3a7640000",
            input: "0x",
            nonce: "0x5",
            transactionIndex: "0x2",
            gasPrice: "0x3b9aca00",
        },
        eth_getTransactionReceipt: {
            blockNumber: "0x64",
            status: "0x1",
            gasUsed: "0x5208",
            effectiveGasPrice: "0x3b9aca00",
        },
        eth_getBlockByNumber: { timestamp: "0x6570f000" },
        eth_blockNumber: "0x66",
        ...overrides,
    };
    return jest.fn(async (method) => {
        const value = responses[method];
        if (value instanceof Error) throw value;
        return value ?? null;
    });
};

describe("evm-rpc-transaction util", () => {
    it("formats wei without losing precision", () => {
        expect(formatUnits(1000000000000000000n)).toBe("1");
        expect(formatUnits(343207812939n)).toBe("0.000000343207812939");
        expect(formatUnits(0n)).toBe("0");
        expect(formatUnits(1500000000n, 9)).toBe("1.5");
    });

    it("builds the detail the extension reads, plus the legacy fields", async () => {
        const detail = await buildEvmTransactionDetail({
            rpcCall: makeNode(),
            hash: HASH,
            network: "optimism",
            symbol: "ETH",
            price: 2000,
        });

        expect(detail).toMatchObject({
            id: HASH,
            hash: HASH,
            network: "optimism",
            symbol: "ETH",
            status: "success",
            block: "100",
            amount: "1",
            fiatAmount: 2000,
            transactionFee: "0.000021",
            transactionType: "transfer",
            timestamp: "1701900288",
            blockNumber: 100,
            confirmations: 3,
            gas: "21000",
            nonce: "5",
            value: "1",
            fee: "0.000021",
            tokensTransferred: [],
        });
        expect(detail.date).toBe("2023-12-06 22:04:48");
    });

    it("marks reverted transactions as failed", async () => {
        const detail = await buildEvmTransactionDetail({
            rpcCall: makeNode({ eth_getTransactionReceipt: { blockNumber: "0x64", status: "0x0", gasUsed: "0x5208", effectiveGasPrice: "0x1" } }),
            hash: HASH,
            network: "base",
            symbol: "ETH",
        });

        expect(detail.status).toBe("failed");
    });

    it("reports a pending transaction while there is no receipt", async () => {
        const detail = await buildEvmTransactionDetail({
            rpcCall: makeNode({ eth_getTransactionReceipt: null }),
            hash: HASH,
            network: "base",
            symbol: "ETH",
        });

        expect(detail).toMatchObject({ status: "pending", block: "", blockNumber: null, confirmations: 0, timestamp: "" });
    });

    it("keeps answering when the block timestamp lookup fails", async () => {
        const detail = await buildEvmTransactionDetail({
            rpcCall: makeNode({ eth_getBlockByNumber: new Error("boom") }),
            hash: HASH,
            network: "arbitrum",
            symbol: "ETH",
        });

        expect(detail.status).toBe("success");
        expect(detail.date).toBe("");
    });

    it("marks contract calls", async () => {
        const base = makeNode();
        const rpcCall = jest.fn(async (method, params) => {
            const result = await base(method, params);
            return method === "eth_getTransactionByHash" ? { ...result, input: "0xa9059cbb00" } : result;
        });

        const detail = await buildEvmTransactionDetail({ rpcCall, hash: HASH, network: "base", symbol: "ETH" });

        expect(detail.transactionType).toBe("call");
    });

    it("returns null for unknown or malformed hashes without calling the node", async () => {
        const rpcCall = makeNode({ eth_getTransactionByHash: null });

        expect(await buildEvmTransactionDetail({ rpcCall, hash: HASH, network: "base", symbol: "ETH" })).toBeNull();

        rpcCall.mockClear();
        expect(await buildEvmTransactionDetail({ rpcCall, hash: "nothex", network: "base", symbol: "ETH" })).toBeNull();
        expect(rpcCall).not.toHaveBeenCalled();
    });

    it("makeRpcCall returns result and throws on a JSON-RPC error", async () => {
        const post = jest.fn().mockResolvedValueOnce({ data: { result: "0x1" } }).mockResolvedValueOnce({ data: { error: { message: "rate limited" } } });
        const rpcCall = makeRpcCall(post, "https://node.invalid");

        await expect(rpcCall("eth_blockNumber", [])).resolves.toBe("0x1");
        await expect(rpcCall("eth_blockNumber", [])).rejects.toThrow("rate limited");
        expect(post).toHaveBeenCalledWith(
            "https://node.invalid",
            expect.objectContaining({ method: "eth_blockNumber" }),
            expect.objectContaining({ timeout: 8000 })
        );
    });
});
