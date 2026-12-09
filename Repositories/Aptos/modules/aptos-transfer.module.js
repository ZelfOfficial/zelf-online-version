const config = require("../../../Core/config");
const { deriveAptosAccount } = require("../../Wallet/modules/aptos");
const { getAptosClient, normalizeAptosAddress, toAptosUpstreamError, withAptosTimeout } = require("./aptos-client");
const { aptosFeeFromGas, decimalToAtomicString } = require("./aptos-format.util");

const simulationError = (simulation) => {
    const error = new Error(`aptos_transaction_simulation_failed:${simulation?.vm_status || "unknown"}`);
    error.status = 422;
    return error;
};

const buildTransfer = async ({ fromAddress, toAddress, amountApt }) => {
    const aptos = getAptosClient();
    const sender = normalizeAptosAddress(fromAddress);
    const recipient = normalizeAptosAddress(toAddress);
    const amountOctas = decimalToAtomicString(amountApt);
    const transaction = await withAptosTimeout(
        aptos.transferCoinTransaction({
            sender,
            recipient,
            amount: amountOctas,
        }),
        "build_transfer"
    );

    return { amountOctas, aptos, recipient, sender, transaction };
};

const simulateTransfer = async ({ aptos, transaction, signerPublicKey, toSimulationError = simulationError }) => {
    const [simulation] = await withAptosTimeout(
        aptos.transaction.simulate.simple({
            transaction,
            signerPublicKey,
            options: {
                estimateGasUnitPrice: true,
            },
        }),
        "simulate_transfer"
    );

    if (!simulation?.success) throw toSimulationError(simulation);
    return simulation;
};

/**
 * Build and simulate a transaction, rebuilding it when the sequence number went stale.
 * `build` receives `params` and returns `{ aptos, transaction, ... }`; it defaults to the native APT builder.
 * `toSimulationError` turns a failed simulation into the thrown error.
 */
const buildAndSimulateTransfer = async (params, signerPublicKey, { build = buildTransfer, toSimulationError = simulationError } = {}) => {
    let lastError;

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const transfer = await build(params);

        try {
            const simulation = await simulateTransfer({ ...transfer, signerPublicKey, toSimulationError });
            return { ...transfer, simulation };
        } catch (exception) {
            lastError = exception;
            if (!String(exception.message || "").includes("SEQUENCE_NUMBER_TOO_OLD")) throw exception;
        }
    }

    throw lastError;
};

/** Gas, fee and party fields shared by native APT and asset transfer estimates. */
const formatSimulation = ({ recipient, sender, simulation }) => {
    const gas = aptosFeeFromGas(simulation.gas_used, simulation.gas_unit_price);
    const maxGas = aptosFeeFromGas(simulation.max_gas_amount, simulation.gas_unit_price);

    return {
        estimatedFeeApt: gas.feeApt,
        estimatedFeeOctas: gas.feeOctas,
        from: sender,
        gasUnitPriceOctas: String(simulation.gas_unit_price || "0"),
        gasUsed: String(simulation.gas_used || "0"),
        maxFeeApt: maxGas.feeApt,
        maxFeeOctas: maxGas.feeOctas,
        maxGasAmount: String(simulation.max_gas_amount || "0"),
        network: String(config.aptos?.network || "mainnet"),
        success: true,
        to: recipient,
        vmStatus: simulation.vm_status || "Executed successfully",
    };
};

const formatEstimate = ({ amountApt, amountOctas, recipient, sender, simulation }) => ({
    amountApt: String(amountApt),
    amountOctas,
    ...formatSimulation({ recipient, sender, simulation }),
});

const estimateTransfer = async ({ fromAddress, toAddress, amountApt }) => {
    try {
        const transfer = await buildAndSimulateTransfer({ fromAddress, toAddress, amountApt });
        return formatEstimate({ ...transfer, amountApt });
    } catch (exception) {
        if (exception?.status >= 400 && exception.status < 500) throw exception;
        throw toAptosUpstreamError(exception, "aptos_transfer_estimation_failed");
    }
};

/**
 * Sign and submit an already simulated transaction, optionally waiting for Fullnode confirmation.
 * Never log or return `account`: it holds the private key.
 */
const submitSimulatedTransfer = async ({ account, aptos, transaction, waitForConfirmation }) => {
    const pending = await withAptosTimeout(aptos.signAndSubmitTransaction({ signer: account, transaction }), "submit_transfer");

    const shouldWait = waitForConfirmation === true || waitForConfirmation === "true";
    let committed = null;

    if (shouldWait) {
        committed = await withAptosTimeout(
            aptos.waitForTransaction({
                transactionHash: pending.hash,
                options: {
                    checkSuccess: true,
                    timeoutSecs: Math.max(Math.ceil((Number(config.aptos?.timeoutMs) || 30000) / 1000), 1),
                    waitForIndexer: false,
                },
            }),
            "confirm_transfer"
        );
    }

    return {
        status: committed ? "success" : "pending",
        success: committed ? committed.success !== false : true,
        txHash: pending.hash,
        version: committed?.version || null,
    };
};

/**
 * Build, simulate, sign and submit a native APT transfer.
 * This authenticated compatibility flow is intended for clients already using
 * the backend secure channel. Browser extensions must sign locally instead.
 */
const sendTransfer = async ({ mnemonic, toAddress, amountApt, waitForConfirmation = false }) => {
    try {
        const account = deriveAptosAccount(mnemonic);
        const transfer = await buildAndSimulateTransfer(
            {
                fromAddress: account.accountAddress.toStringLong(),
                toAddress,
                amountApt,
            },
            account.publicKey
        );
        const estimate = formatEstimate({ ...transfer, amountApt });
        const submitted = await submitSimulatedTransfer({
            account,
            aptos: transfer.aptos,
            transaction: transfer.transaction,
            waitForConfirmation,
        });

        return { ...estimate, ...submitted };
    } catch (exception) {
        if (exception?.status >= 400 && exception.status < 500) throw exception;
        throw toAptosUpstreamError(exception, "aptos_transfer_failed");
    }
};

const FA_METADATA = "0x1::fungible_asset::Metadata";
const FA_ADDRESS_PATTERN = /^0x[0-9a-f]{1,64}$/i;
const COIN_TYPE_PATTERN = /^0x[0-9a-f]{1,64}::[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*$/;
const NATIVE_COIN_TYPE = "0x1::aptos_coin::AptosCoin";

const assetError = (code, status = 422) => {
    const error = new Error(code);
    error.status = status;
    error.code = code;
    return error;
};

const normalizeCoinType = (coinType) => {
    const [address, moduleName, structName] = coinType.split("::");
    return `${normalizeAptosAddress(address)}::${moduleName}::${structName}`;
};

/**
 * Asset to move: a fungible-asset metadata address (USDt…) or a legacy coin type.
 * Native APT is rejected here so it keeps using POST /aptos/transfer/send.
 * @param {string} assetTypeInput
 * @returns {{ kind: "fa"|"coin", assetType: string }}
 */
const parseAssetType = (assetTypeInput) => {
    const raw = String(assetTypeInput || "").trim();

    if (COIN_TYPE_PATTERN.test(raw)) {
        const coinType = normalizeCoinType(raw);
        if (coinType.toLowerCase() === normalizeCoinType(NATIVE_COIN_TYPE).toLowerCase()) {
            throw assetError("aptos_asset_is_native_use_transfer_send", 409);
        }
        return { kind: "coin", assetType: coinType };
    }

    if (FA_ADDRESS_PATTERN.test(raw)) {
        const metadata = normalizeAptosAddress(raw);
        if (BigInt(metadata) === 10n) throw assetError("aptos_asset_is_native_use_transfer_send", 409);
        return { kind: "fa", assetType: metadata };
    }

    throw assetError("aptos_asset_type_invalid", 400);
};

/**
 * Decimals read from the chain, never from the client.
 * @returns {Promise<number>}
 */
const getAssetDecimals = async (aptos, { kind, assetType }) => {
    const payload =
        kind === "fa"
            ? { function: "0x1::fungible_asset::decimals", typeArguments: [FA_METADATA], functionArguments: [assetType] }
            : { function: "0x1::coin::decimals", typeArguments: [assetType], functionArguments: [] };

    try {
        const [decimals] = await withAptosTimeout(aptos.view({ payload }), "asset_decimals");
        const value = Number(decimals);
        if (!Number.isInteger(value) || value < 0 || value > 32) throw assetError("aptos_asset_not_found", 404);
        return value;
    } catch (exception) {
        if (exception?.code === "aptos_asset_not_found") throw exception;
        if (exception?.status >= 400 && exception.status < 500) throw assetError("aptos_asset_not_found", 404);
        throw toAptosUpstreamError(exception, "aptos_asset_unavailable");
    }
};

/** Failed simulation of an asset transfer: explicit codes for the two cases a user can fix. */
const assetSimulationError = (simulation) => {
    const vmStatus = String(simulation?.vm_status || "unknown");
    if (/INSUFFICIENT_BALANCE_FOR_TRANSACTION_FEE/i.test(vmStatus)) return assetError("aptos_insufficient_apt_for_fee");
    if (/EINSUFFICIENT_BALANCE/i.test(vmStatus)) return assetError("aptos_insufficient_token_balance");
    return simulationError(simulation);
};

/** The Fullnode can reject the simulation itself (e.g. prologue fee check) instead of returning vm_status. */
const toAssetSimulationFailure = (exception) => {
    const text = `${exception?.message || ""} ${exception?.data?.message || ""} ${exception?.data?.vm_error_code || ""}`;
    if (/INSUFFICIENT_BALANCE_FOR_TRANSACTION_FEE/i.test(text)) return assetError("aptos_insufficient_apt_for_fee");
    if (/EINSUFFICIENT_BALANCE/i.test(text)) return assetError("aptos_insufficient_token_balance");
    return exception;
};

const buildAssetTransfer = async ({ fromAddress, toAddress, amount, asset }) => {
    const aptos = getAptosClient();
    const sender = normalizeAptosAddress(fromAddress);
    const recipient = normalizeAptosAddress(toAddress);
    const decimals = await getAssetDecimals(aptos, asset);

    let amountAtomic;
    try {
        amountAtomic = decimalToAtomicString(amount, decimals);
    } catch (exception) {
        throw assetError(exception?.message || "aptos_amount_invalid", 400);
    }
    if (BigInt(amountAtomic) <= 0n) throw assetError("aptos_amount_invalid", 400);

    const data =
        asset.kind === "fa"
            ? {
                  function: "0x1::primary_fungible_store::transfer",
                  typeArguments: [FA_METADATA],
                  functionArguments: [asset.assetType, recipient, amountAtomic],
              }
            : {
                  function: "0x1::aptos_account::transfer_coins",
                  typeArguments: [asset.assetType],
                  functionArguments: [recipient, amountAtomic],
              };

    const transaction = await withAptosTimeout(aptos.transaction.build.simple({ sender, data }), "build_transfer");
    return { amountAtomic, aptos, decimals, recipient, sender, transaction };
};

const buildAndSimulateAssetTransfer = async (params, signerPublicKey) => {
    try {
        return await buildAndSimulateTransfer(params, signerPublicKey, {
            build: buildAssetTransfer,
            toSimulationError: assetSimulationError,
        });
    } catch (exception) {
        throw toAssetSimulationFailure(exception);
    }
};

const formatAssetEstimate = ({ amount, amountAtomic, asset, decimals, recipient, sender, simulation }) => ({
    amount: String(amount),
    amountAtomic,
    assetType: asset.assetType,
    decimals,
    ...formatSimulation({ recipient, sender, simulation }),
});

/**
 * Simulate sending a fungible asset (USDt…) or a coin. The fee is always paid in APT.
 */
const estimateAssetTransfer = async ({ fromAddress, toAddress, amount, assetType }) => {
    try {
        const asset = parseAssetType(assetType);
        const transfer = await buildAndSimulateAssetTransfer({ fromAddress, toAddress, amount, asset });
        return formatAssetEstimate({ ...transfer, amount, asset });
    } catch (exception) {
        if (exception?.status >= 400 && exception.status < 500) throw exception;
        throw toAptosUpstreamError(exception, "aptos_transfer_estimation_failed");
    }
};

/**
 * Build, simulate, sign and submit a fungible-asset (USDt…) or coin transfer.
 * Separate from sendTransfer on purpose: the native route ignores unknown fields, so a token
 * request must never reach it. Native APT is rejected here.
 */
const sendAssetTransfer = async ({ mnemonic, toAddress, amount, assetType, waitForConfirmation = false }) => {
    try {
        const asset = parseAssetType(assetType);
        const account = deriveAptosAccount(mnemonic);
        const transfer = await buildAndSimulateAssetTransfer(
            {
                fromAddress: account.accountAddress.toStringLong(),
                toAddress,
                amount,
                asset,
            },
            account.publicKey
        );
        const estimate = formatAssetEstimate({ ...transfer, amount, asset });
        const submitted = await submitSimulatedTransfer({
            account,
            aptos: transfer.aptos,
            transaction: transfer.transaction,
            waitForConfirmation,
        });

        return { ...estimate, ...submitted };
    } catch (exception) {
        if (exception?.status >= 400 && exception.status < 500) throw exception;
        throw toAptosUpstreamError(exception, "aptos_transfer_failed");
    }
};

module.exports = {
    buildAssetTransfer,
    buildTransfer,
    buildAndSimulateTransfer,
    estimateAssetTransfer,
    estimateTransfer,
    formatEstimate,
    formatSimulation,
    parseAssetType,
    sendAssetTransfer,
    sendTransfer,
    simulateTransfer,
    simulationError,
    submitSimulatedTransfer,
};
