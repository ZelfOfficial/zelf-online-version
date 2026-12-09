require("dotenv").config();
const urlBase = process.env.MICROSERVICES_BOGOTA_URL;
const token = process.env.MICROSERVICES_BOGOTA_TOKEN;
const axios = require("axios");
const moment = require("moment");
const https = require("https");

const config = require("../../../Core/config");
const { mapGasOracleToTrackerShape, weiHexToGwei, weiHexToEth, gasTrackerFromNetworkGwei } = require("./etherscan-gas-tracker.util");
const { getCleanInstance } = require("../../../Core/axios");
const {
    buildNativeEthHoldingRow,
    getEthereumPortfolioViaAlchemy,
    getEthereumPortfolioViaEthplorer,
    isAlchemyEthereumConfigured,
    sumFiatBalance,
} = require("./ethereum-address-holdings.util");
const {
    getNaasNodeUrl,
    NAAS_CHAIN,
    refreshNaasCatalogAfterUnauthorized,
    isNaasNodeUnauthorizedError,
} = require("../../../Core/naas-gateway-catalog");
const { getTickerPrice } = require("../../binance/modules/binance.module");
const { fetchEvmTransactionParts, makeRpcCall, formatUnits, toBigInt } = require("./evm-rpc-transaction.util");
const {
    normalizeTransactionLimit,
    normalizePage,
    mapEtherscanV2Transaction,
    mapRouteScanTransaction,
    buildListResponse,
    fetchTransactionsFromEtherscanV2,
    fetchTransactionsFromRouteScan,
    runTransactionProviderLadder,
    withTxListDeadline,
    DEFAULT_TX_TIMEOUT_MS,
    TX_LIST_DEADLINE_MS,
    ETH_ADDRESS_OVERVIEW_TX_CAP_MS,
    formatUtcIsoDate,
} = require("./evm-transaction-list.util");
const ETH_MAINNET_CHAIN_ID = 1;

const instance = getCleanInstance(1000);
const agent = new https.Agent({ rejectUnauthorized: true });

/** Etherscan API V2 (V1 /api deprecated as of Aug 2025) */
const ETHERSCAN_V2_API = process.env.ETHERSCAN_V2_API || "https://api.etherscan.io/v2/api";

const CHAIN_ID_BY_ENV = {
    bogota: 1,
    production: 1,
    development: 11155111, // Sepolia
};

const etherscanKeyForGas = () => String(process.env.ETHERSCAN_API_KEY || "").trim();

const infuraProjectId = () => process.env.INFURA_APIKEY || config.etherscan.apiKey;

const getGasTrackerFromRpc = async (isSepolia) => {
    const pid = infuraProjectId();
    const rpcUrl = isSepolia
        ? process.env.ETH_SEPOLIA_RPC_URL || null
        : process.env.ETH_MAINNET_RPC_URL || null;

    if (!rpcUrl) {
        throw new Error("gas_tracker_rpc_unconfigured");
    }

    const { data } = await axios.post(
        rpcUrl,
        { jsonrpc: "2.0", id: 1, method: "eth_gasPrice", params: [] },
        { headers: { "Content-Type": "application/json" }, timeout: 30000 }
    );

    if (data.error) throw new Error(data.error.message || "eth_gasPrice_failed");

    const gwei = weiHexToGwei(data.result);
    return gasTrackerFromNetworkGwei(gwei);
};

const environment = "production";

/**
 * Shape Ethplorer-like payload from JSON-RPC eth_getBalance (no ERC-20 list).
 * @param {string} address
 * @returns {Promise<{ ETH: { balance: number }, tokens: [] }>}
 */
const fetchAddressInfoViaEthRpc = async (address, didRefresh401 = false) => {
    const pid = infuraProjectId();
    const ethMainnet = process.env.ETH_MAINNET_RPC_URL || null;
    let catalogEthRpc = null;
    try {
        catalogEthRpc = await getNaasNodeUrl(NAAS_CHAIN.ETHEREUM);
    } catch {
        catalogEthRpc = null;
    }
    const rpcUrl =
        ethMainnet ||
        catalogEthRpc ||
        (pid ? `https://mainnet.infura.io/v3/${pid}` : null);

    if (!rpcUrl) {
        throw new Error("ethplorer_fallback_rpc_unconfigured");
    }

    const usedNaasCatalogFallback = Boolean(!ethMainnet && catalogEthRpc && rpcUrl === catalogEthRpc);

    try {
        const { data } = await instance.post(
            rpcUrl,
            { id: 0, method: "eth_getBalance", params: [address, "latest"], jsonrpc: "2.0" },
            { headers: { "Content-Type": "application/json" } }
        );

        if (data.error) {
            throw new Error(data.error.message || "eth_getBalance_failed");
        }

        return { ETH: { balance: weiHexToEth(data.result) }, tokens: [] };
    } catch (err) {
        if (
            !didRefresh401 &&
            usedNaasCatalogFallback &&
            isNaasNodeUnauthorizedError(err)
        ) {
            await refreshNaasCatalogAfterUnauthorized();
            return fetchAddressInfoViaEthRpc(address, true);
        }
        throw err;
    }
};

/**
 * @param {*} params
 */
const getAddress = async (params) => {
    try {
        const address = params.address;
        const { price } = await getTickerPrice({ symbol: "ETH" });

        const txListPromise = withTxListDeadline(
            getTransactionsList({
                address,
                page: "1",
                show: "10",
                deadlineMs: ETH_ADDRESS_OVERVIEW_TX_CAP_MS,
            }),
            ETH_ADDRESS_OVERVIEW_TX_CAP_MS
        );

        let nativeEthBalance;
        let erc20Tokens = [];
        let totalErc20Count = 0;

        if (isAlchemyEthereumConfigured()) {
            try {
                const portfolio = await getEthereumPortfolioViaAlchemy(address);
                nativeEthBalance = portfolio.nativeEthBalance;
                erc20Tokens = portfolio.tokens;
                totalErc20Count = portfolio.totalTokenCount;
            } catch (alchemyError) {
                console.error({ alchemyPortfolioError: alchemyError.message || alchemyError });
            }
        }

        if (nativeEthBalance === undefined) {
            try {
                const portfolio = await getEthereumPortfolioViaEthplorer(address);
                nativeEthBalance = portfolio.nativeEthBalance;
                erc20Tokens = portfolio.tokens;
                totalErc20Count = portfolio.totalTokenCount;
            } catch (ethplorerError) {
                console.error({ ethplorerPortfolioError: ethplorerError.message || ethplorerError });
                const rpcFallback = await fetchAddressInfoViaEthRpc(address);
                nativeEthBalance = rpcFallback.ETH.balance;
                erc20Tokens = [];
                totalErc20Count = 0;
            }
        }

        const tokens = [...erc20Tokens, buildNativeEthHoldingRow(nativeEthBalance, price)];
        const txListResult = await txListPromise;
        const transactions = txListResult?.transactions || [];

        const fiatBalance = nativeEthBalance * price;
        const response = {
            address,
            balance: nativeEthBalance,
            fiatBalance,
            type: "system_account",
            account: {
                asset: "ETH",
                fiatBalance: fiatBalance.toString(),
                price,
            },
            tokenHoldings: {
                total: totalErc20Count + 1,
                balance: sumFiatBalance(tokens).toString(),
                tokens,
            },
            transactions,
        };

        return response;
    } catch (error) {
        console.error({ error });
    }
};

const getGasTracker = async (params) => {
    const env = params?.env || environment;
    const chainId = CHAIN_ID_BY_ENV[env] ?? CHAIN_ID_BY_ENV.production;
    const apiKey = etherscanKeyForGas();
    const isSepolia = env === "development";

    try {
        const { data } = await instance.get(ETHERSCAN_V2_API, {
            params: {
                chainid: chainId,
                module: "gastracker",
                action: "gasoracle",
                apikey: apiKey,
            },
        });

        if (String(data.status) === "1" && data.result) {
            const mapped = mapGasOracleToTrackerShape(data.result);
            if (mapped) return mapped;
        }
    } catch (error) {
        console.error({ error: error.message || error });
    }

    try {
        return await getGasTrackerFromRpc(isSepolia);
    } catch (rpcError) {
        console.error({ error: rpcError.message || rpcError });
        throw new Error("gas_tracker_unavailable");
    }
};

/**
 * get transaction status
 * @param {Object} params
 */
const getTransactionStatus = async (params) => {
    try {
        const id = params.id;

        const { data } = await instance.get(`${urlBase}/api/evm-tx/ethereum-transaction?address=${id}`, {
            headers: {
                Authorization: `Bearer ${token}`,
            },
        });

        return data;
    } catch (exception) {
        const error = new Error("transaction_not_found");

        error.status = 404;

        throw error;
    }
};

const getTransactionsList = async (params) => {
    const address = params.address;
    const show = normalizeTransactionLimit(params.show, 10);
    const page = normalizePage(params.page || 1);
    const deadlineMs = params.deadlineMs || TX_LIST_DEADLINE_MS;
    const routeScanNext = params.routeScanNext || params.nextCursor;

    let price = 0;
    try {
        const ticker = await getTickerPrice({ symbol: "ETH" });
        price = Number(ticker?.price || 0);
    } catch (_) {}

    const httpGet = (url, options) => instance.get(url, options);

    const ladderResult = await runTransactionProviderLadder(
        [
            async (hopTimeout, walkDeadlineMs) => {
                const routeScanPage = await fetchTransactionsFromRouteScan(httpGet, {
                    chainId: ETH_MAINNET_CHAIN_ID,
                    address,
                    limit: show,
                    page,
                    nextToken: routeScanNext,
                    timeout: hopTimeout,
                    deadlineMs: walkDeadlineMs ?? hopTimeout,
                });

                if (routeScanPage.incomplete) {
                    return {
                        ...buildListResponse([], {
                            page,
                            show,
                            incomplete: true,
                            hasMore: routeScanPage.hasMore,
                            pagingNote: routeScanPage.pagingNote,
                        }),
                        source: "routescan",
                    };
                }

                const transactions = routeScanPage.items.map((tx) =>
                    mapRouteScanTransaction(tx, address, { asset: "ETH", price })
                );

                return {
                    ...buildListResponse(transactions, {
                        page,
                        show,
                        nextCursor: routeScanPage.nextToken,
                    }),
                    source: "routescan",
                };
            },
            async (timeout) => {
                const etherscanItems = await fetchTransactionsFromEtherscanV2(httpGet, {
                    chainId: ETH_MAINNET_CHAIN_ID,
                    address,
                    page,
                    offset: show,
                    timeout,
                });
                const transactions = etherscanItems.map((tx) =>
                    mapEtherscanV2Transaction(tx, address, { asset: "ETH", price })
                );

                return { ...buildListResponse(transactions, { page, show }), source: "etherscan_v2" };
            },
            async (timeout) => {
                const bogotaUrl = process.env.MICROSERVICES_BOGOTA_URL || urlBase;
                const bogotaToken = process.env.MICROSERVICES_BOGOTA_TOKEN || token;
                if (!bogotaUrl || !bogotaToken) return null;

                const { data } = await instance.get(
                    `${bogotaUrl}/api/evm-tx/ethereum-transactions?address=${address}&show=${show}`,
                    {
                        headers: { Authorization: `Bearer ${bogotaToken}` },
                        timeout,
                    }
                );

                if (!Array.isArray(data) || data.length === 0) return null;

                return {
                    pagination: { records: String(data.length), pages: "1", page: String(page) },
                    transactions: data,
                    source: "bogota",
                };
            },
        ],
        { deadlineMs }
    );

    if (ladderResult) return ladderResult;

    return {
        pagination: { records: "0", pages: "0", page: String(page) },
        transactions: [],
    };
};

const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topicAddress = (topic) => (typeof topic === "string" && topic.length === 66 ? `0x${topic.slice(26)}`.toLowerCase() : "");

/** Nodo de Ethereum: variable de entorno, catalogo de NaaS o Infura, en ese orden. */
const resolveEthMainnetRpcUrl = async () => {
    if (process.env.ETH_MAINNET_RPC_URL) return process.env.ETH_MAINNET_RPC_URL;

    try {
        const catalogUrl = await getNaasNodeUrl(NAAS_CHAIN.ETHEREUM);
        if (catalogUrl) return catalogUrl;
    } catch (_) {}

    const pid = infuraProjectId();
    return pid ? `https://mainnet.infura.io/v3/${pid}` : null;
};

const readErc20Text = (hex) => {
    try {
        if (!hex || hex === "0x") return "";
        const raw = hex.slice(2);
        if (raw.length === 64) return Buffer.from(raw, "hex").toString("utf8").replace(/\0/g, "").trim();
        const length = parseInt(raw.slice(64, 128), 16);
        return Buffer.from(raw.slice(128, 128 + length * 2), "hex").toString("utf8").trim();
    } catch (_) {
        return "";
    }
};

/**
 * Pierna de regreso de un swap: el ultimo Transfer ERC-20 hacia quien envio la transaccion, de
 * preferencia el que sale del contrato destino (router) y, si no hay, el de cualquier origen
 * (pools que pagan directo al usuario). Simbolo y decimales se leen del contrato.
 */
const findSwapReturnLeg = async (rpcCall, receipt, tx) => {
    const logs = (Array.isArray(receipt?.logs) ? receipt.logs : []).filter(
        (log) => log?.topics?.[0] === ERC20_TRANSFER_TOPIC && log.topics.length === 3
    );
    const router = String(tx.to || "").toLowerCase();
    const sender = String(tx.from || "").toLowerCase();

    const toSender = logs.filter((log) => topicAddress(log.topics[2]) === sender);
    const log = [...toSender].reverse().find((entry) => topicAddress(entry.topics[1]) === router) || toSender[toSender.length - 1];

    if (!log) return null;

    const [decimalsHex, symbolHex] = await Promise.all([
        rpcCall("eth_call", [{ to: log.address, data: "0x313ce567" }, "latest"]).catch(() => null),
        rpcCall("eth_call", [{ to: log.address, data: "0x95d89b41" }, "latest"]).catch(() => null),
    ]);
    const decimals = decimalsHex && decimalsHex !== "0x" ? parseInt(decimalsHex, 16) : 18;

    return {
        swapAmount: formatUnits(toBigInt(log.data), Number.isInteger(decimals) && decimals >= 0 && decimals <= 36 ? decimals : 18),
        swapSymbol: readErc20Text(symbolHex),
        swapContractAddress: log.address,
    };
};

/**
 * get transaction status v2
 * Se lee del nodo; el detalle ya no depende del sitio web de OKLink.
 * @param {Object} params
 */
const getTransactionStatusV2 = async (params) => {
    try {
        const { id } = params;

        const rpcUrl = await resolveEthMainnetRpcUrl();
        if (!rpcUrl) return null;

        const rpcCall = makeRpcCall((...args) => instance.post(...args), rpcUrl);
        const parts = await fetchEvmTransactionParts(rpcCall, id);

        if (!parts) return null;

        const { tx, receipt, mined, blockNumber, timestamp, latestBlock } = parts;

        let price = 0;
        try {
            const ticker = await getTickerPrice({ symbol: "ETH" });
            price = Number(ticker?.price || 0);
        } catch (_) {}

        const gasPriceWei = toBigInt(receipt?.effectiveGasPrice || tx.gasPrice);
        const type = tx.input === "0x" ? "transfer" : "swap";

        const transaction = {
            age: timestamp ? moment(timestamp * 1000).fromNow() : "",
            amount: formatUnits(toBigInt(tx.value)),
            assetPrice: String(price),
            block: mined ? blockNumber : null,
            confirmations: mined && latestBlock >= blockNumber ? latestBlock - blockNumber + 1 : 0,
            date: timestamp ? moment(timestamp * 1000).format("YYYY-MM-DD HH:mm:ss") : "",
            from: tx.from,
            gasPrice: formatUnits(gasPriceWei, 9),
            hash: id,
            image: "",
            status: !mined ? "Pending" : receipt.status === "0x1" ? "Success" : "fail",
            to: tx.to,
            txnFee: formatUnits(toBigInt(receipt?.gasUsed) * gasPriceWei),
            type,
        };

        if (type === "swap" && mined) {
            const leg = await findSwapReturnLeg(rpcCall, receipt, tx).catch(() => null);
            if (leg) Object.assign(transaction, leg);
        }

        return transaction;
    } catch (error) {
        console.error({ ethereumTransactionV2Error: error?.message || error });
    }

    return null;
};

module.exports = {
    getAddress,
    getGasTracker,
    getTransactionsList,
    getTransactionStatus,
    getTransactionStatusV2,
};
