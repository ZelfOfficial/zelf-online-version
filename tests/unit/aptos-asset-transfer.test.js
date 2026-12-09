const mockAptos = {
    view: jest.fn(),
    transferCoinTransaction: jest.fn(),
    transaction: {
        build: { simple: jest.fn() },
        simulate: { simple: jest.fn() },
    },
    signAndSubmitTransaction: jest.fn(),
    waitForTransaction: jest.fn(),
};

jest.mock("../../Repositories/Aptos/modules/aptos-client", () => {
    const actual = jest.requireActual("../../Repositories/Aptos/modules/aptos-client");
    return { ...actual, getAptosClient: () => mockAptos };
});

const Module = require("../../Repositories/Aptos/modules/aptos-transfer.module");

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SENDER = "0xeb663b681209e7087d681c5d3eed12aaa8e1915e7c87794542c3f96e94b3d3bf";
const RECIPIENT = "0x" + "b".repeat(64);
const USDT = "0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b";
const COIN = "0xf22bede237a07e121b56d91a491eb7bcdfd1f5907926a9e58338f964a01b17fa::asset::USDC";

const okSimulation = { success: true, gas_used: "12", gas_unit_price: "100", max_gas_amount: "200", vm_status: "Executed successfully" };

beforeEach(() => {
    jest.clearAllMocks();
    mockAptos.view.mockResolvedValue([6]);
    mockAptos.transaction.build.simple.mockImplementation(async (args) => ({ built: args }));
    mockAptos.transferCoinTransaction.mockImplementation(async (args) => ({ native: args }));
    mockAptos.transaction.simulate.simple.mockResolvedValue([okSimulation]);
    mockAptos.signAndSubmitTransaction.mockResolvedValue({ hash: "0x" + "c".repeat(64) });
    mockAptos.waitForTransaction.mockResolvedValue({ success: true, version: "123" });
});

describe("Aptos asset transfer (USDt and other tokens)", () => {
    it("parses fungible assets and coins and rejects native APT", () => {
        expect(Module.parseAssetType(USDT)).toEqual({ kind: "fa", assetType: USDT });
        expect(Module.parseAssetType(COIN)).toEqual({ kind: "coin", assetType: COIN });
        for (const native of ["0xa", "0x" + "0".repeat(63) + "a", "0x1::aptos_coin::AptosCoin"]) {
            expect(() => Module.parseAssetType(native)).toThrow("aptos_asset_is_native_use_transfer_send");
        }
        expect(() => Module.parseAssetType("USDt")).toThrow("aptos_asset_type_invalid");
        expect(() => Module.parseAssetType("")).toThrow("aptos_asset_type_invalid");
    });

    it("sends a fungible asset with primary_fungible_store::transfer and on-chain decimals", async () => {
        const result = await Module.sendAssetTransfer({
            mnemonic: MNEMONIC,
            toAddress: RECIPIENT,
            amount: "10.5",
            assetType: USDT,
            waitForConfirmation: true,
        });

        expect(mockAptos.view).toHaveBeenCalledWith({
            payload: {
                function: "0x1::fungible_asset::decimals",
                typeArguments: ["0x1::fungible_asset::Metadata"],
                functionArguments: [USDT],
            },
        });
        expect(mockAptos.transaction.build.simple).toHaveBeenCalledWith({
            sender: SENDER,
            data: {
                function: "0x1::primary_fungible_store::transfer",
                typeArguments: ["0x1::fungible_asset::Metadata"],
                functionArguments: [USDT, RECIPIENT, "10500000"],
            },
        });
        expect(mockAptos.transferCoinTransaction).not.toHaveBeenCalled();
        expect(result).toMatchObject({
            amount: "10.5",
            amountAtomic: "10500000",
            assetType: USDT,
            decimals: 6,
            from: SENDER,
            to: RECIPIENT,
            status: "success",
            success: true,
            txHash: "0x" + "c".repeat(64),
        });
        expect(JSON.stringify(result)).not.toContain("abandon");
    });

    it("sends a coin type with aptos_account::transfer_coins", async () => {
        mockAptos.view.mockResolvedValue(["8"]);
        await Module.sendAssetTransfer({ mnemonic: MNEMONIC, toAddress: RECIPIENT, amount: "1", assetType: COIN });

        expect(mockAptos.view).toHaveBeenCalledWith({
            payload: { function: "0x1::coin::decimals", typeArguments: [COIN], functionArguments: [] },
        });
        expect(mockAptos.transaction.build.simple).toHaveBeenCalledWith({
            sender: SENDER,
            data: { function: "0x1::aptos_account::transfer_coins", typeArguments: [COIN], functionArguments: [RECIPIENT, "100000000"] },
        });
    });

    it("rejects amounts with more decimals than the token, or zero", async () => {
        await expect(
            Module.sendAssetTransfer({ mnemonic: MNEMONIC, toAddress: RECIPIENT, amount: "1.0000001", assetType: USDT })
        ).rejects.toMatchObject({ status: 400 });
        await expect(
            Module.sendAssetTransfer({ mnemonic: MNEMONIC, toAddress: RECIPIENT, amount: "0", assetType: USDT })
        ).rejects.toMatchObject({ status: 400, code: "aptos_amount_must_be_greater_than_zero" });
        expect(mockAptos.signAndSubmitTransaction).not.toHaveBeenCalled();
    });

    it("explains a missing APT fee and a short token balance, and never submits", async () => {
        mockAptos.transaction.simulate.simple.mockResolvedValueOnce([
            { ...okSimulation, success: false, vm_status: "INSUFFICIENT_BALANCE_FOR_TRANSACTION_FEE" },
        ]);
        await expect(
            Module.sendAssetTransfer({ mnemonic: MNEMONIC, toAddress: RECIPIENT, amount: "1", assetType: USDT })
        ).rejects.toMatchObject({ status: 422, code: "aptos_insufficient_apt_for_fee" });

        mockAptos.transaction.simulate.simple.mockResolvedValueOnce([
            {
                ...okSimulation,
                success: false,
                vm_status: "Move abort in 0x1::fungible_asset: EINSUFFICIENT_BALANCE(0x10004): Insufficient balance in the fungible asset store.",
            },
        ]);
        await expect(
            Module.sendAssetTransfer({ mnemonic: MNEMONIC, toAddress: RECIPIENT, amount: "1", assetType: USDT })
        ).rejects.toMatchObject({ status: 422, code: "aptos_insufficient_token_balance" });

        const rejected = new Error("Invalid transaction: Type: Validation Code: INSUFFICIENT_BALANCE_FOR_TRANSACTION_FEE");
        rejected.status = 400;
        mockAptos.transaction.simulate.simple.mockRejectedValueOnce(rejected);
        await expect(
            Module.sendAssetTransfer({ mnemonic: MNEMONIC, toAddress: RECIPIENT, amount: "1", assetType: USDT })
        ).rejects.toMatchObject({ status: 422, code: "aptos_insufficient_apt_for_fee" });

        expect(mockAptos.signAndSubmitTransaction).not.toHaveBeenCalled();
    });

    it("reports an unknown asset as not found", async () => {
        const missing = new Error("not found");
        missing.status = 404;
        mockAptos.view.mockRejectedValueOnce(missing);
        await expect(
            Module.sendAssetTransfer({ mnemonic: MNEMONIC, toAddress: RECIPIENT, amount: "1", assetType: USDT })
        ).rejects.toMatchObject({ status: 404, code: "aptos_asset_not_found" });
    });

    it("estimates without a mnemonic", async () => {
        const estimate = await Module.estimateAssetTransfer({ fromAddress: SENDER, toAddress: RECIPIENT, amount: "2", assetType: USDT });
        expect(estimate).toMatchObject({ amount: "2", amountAtomic: "2000000", assetType: USDT, decimals: 6, estimatedFeeApt: expect.any(String) });
        expect(mockAptos.signAndSubmitTransaction).not.toHaveBeenCalled();
    });

    it("keeps the native APT send on transferCoinTransaction", async () => {
        const result = await Module.sendTransfer({ mnemonic: MNEMONIC, toAddress: RECIPIENT, amountApt: "0.25" });
        expect(mockAptos.transferCoinTransaction).toHaveBeenCalledWith({ sender: SENDER, recipient: RECIPIENT, amount: "25000000" });
        expect(mockAptos.transaction.build.simple).not.toHaveBeenCalled();
        expect(result).toMatchObject({ amountApt: "0.25", amountOctas: "25000000", status: "pending", success: true });
    });
});

describe("Aptos asset transfer validation", () => {
    const Middleware = require("../../Repositories/Aptos/middlewares/aptos.middleware");

    const run = async (body) => {
        const ctx = { request: { body } };
        const next = jest.fn();
        await Middleware.validateSendAssetTransfer(ctx, next);
        return { ctx, next };
    };

    it("rejects a native-style body without amount and assetType", async () => {
        const { ctx, next } = await run({ mnemonic: "m", toAddress: RECIPIENT, amountApt: "1" });
        expect(next).not.toHaveBeenCalled();
        expect(ctx.status).toBe(409);
    });

    it("accepts amount and assetType", async () => {
        const { next } = await run({ mnemonic: "m", toAddress: RECIPIENT, amount: "1", assetType: USDT, waitForConfirmation: true });
        expect(next).toHaveBeenCalled();
    });
});
