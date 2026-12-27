const moment = require("moment");
const { atomicToDecimalString, calculateFiatBalance } = require("../../Aptos/modules/aptos-format.util");
const COMMON_TOKENS = require("../data/common-tokens.json");
const { normalizeTransactionHash, normalizeTronAddress, tronError, tronGet, tronPost } = require("./tron-client");
const { hexToTronAddress, toTronAddress } = require("./tron-address.util");
const { getTronPrices } = require("./tron-price.util");

const TRX_LOGO = "https://s2.coinmarketcap.com/static/img/coins/64x64/1958.png";
const TRX_DECIMALS = 6;
const DEFAULT_PAGE_SIZE = 10;
/** Largest page TronGrid returns. */
const PROVIDER_MAX_ROWS = 200;
/** `transfer(address,uint256)` */
const TRC20_TRANSFER_SELECTOR = "a9059cbb";
/** keccak256("Transfer(address,address,uint256)") */
const TRC20_TRANSFER_TOPIC = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/**
 * Right after a payment, bots send 1 or 2 sun from an address that looks like the real one, hoping
 * the owner copies it from the history. Incoming TRX below 0.001 is left out of the list.
 */
const INCOMING_DUST_SUN = 1000n;

/**
 * Anyone can create a token named "USDT" and airdrop it with a phishing link in its name.
 * Balances and history only include the contracts in this list.
 */
const TOKENS_BY_CONTRACT = new Map(COMMON_TOKENS.map((token) => [token.contractAddress, token]));

const getPageOptions = (query = {}) => {
    const page = Math.max(Number.parseInt(query.page, 10) || 0, 0);
    const requestedShow = Number.parseInt(query.show, 10) || DEFAULT_PAGE_SIZE;
    const show = Math.min(Math.max(requestedShow, 1), 100);
    return { page, show, offset: page * show };
};

const toBigInt = (value) => (/^\d+$/.test(String(value ?? "")) ? BigInt(value) : 0n);

const trxFromSun = (sun) => atomicToDecimalString(toBigInt(sun).toString(), TRX_DECIMALS);

const formatDate = (timestamp) => (timestamp ? moment.utc(timestamp).format("YYYY-MM-DD HH:mm:ss") : "");

/** null when the account was never activated on the network. */
const fetchAccount = async (address) => {
    const body = await tronGet(`/v1/accounts/${address}`, { fallback: "tron_balance_unavailable" });
    return body.data?.[0] || null;
};

/**
 * Atomic balance per contract.
 * An address that only ever received tokens is not an activated account, so `/v1/accounts` answers
 * with an empty list although the USDT is there. The token endpoint does report it.
 */
const fetchTokenBalances = async (address, account) => {
    const rows = account
        ? account.trc20 || []
        : (
              await tronGet(`/v1/accounts/${address}/trc20/balance`, {
                  params: { limit: PROVIDER_MAX_ROWS },
                  fallback: "tron_balance_unavailable",
              })
          ).data || [];

    return new Map(rows.flatMap((row) => Object.entries(row)));
};

const buildToken = ({ symbol, name, decimals, image, contractAddress }, atomicAmount, priceOf) => {
    const amount = atomicToDecimalString(toBigInt(atomicAmount).toString(), decimals);
    const price = priceOf(symbol);
    const fiatBalance = calculateFiatBalance(amount, price);

    return {
        _fiatBalance: String(fiatBalance),
        address_token: contractAddress || "TRX",
        amount,
        decimals,
        fiatBalance,
        image,
        name,
        price,
        symbol,
        tokenStandard: contractAddress ? "TRC20" : "native",
        tokenType: contractAddress ? "TRC20" : "TRX",
    };
};

const buildNativeToken = (sun, priceOf) => buildToken({ symbol: "TRX", name: "TRON", decimals: TRX_DECIMALS, image: TRX_LOGO }, sun, priceOf);

/** TRX first, then the known tokens the address holds, highest value first. */
const getAssets = async (address, priceOf) => {
    const account = await fetchAccount(address);
    const balances = await fetchTokenBalances(address, account);

    const tokens = [];
    for (const [contract, amount] of balances) {
        const token = TOKENS_BY_CONTRACT.get(contract);
        if (token && toBigInt(amount) > 0n) tokens.push(buildToken(token, amount, priceOf));
    }
    tokens.sort((a, b) => b.fiatBalance - a.fiatBalance);

    return { activated: Boolean(account), tokens: [buildNativeToken(account?.balance || 0, priceOf), ...tokens] };
};

const getNativeBalance = async (addressInput) => {
    const account = await fetchAccount(normalizeTronAddress(addressInput));
    return trxFromSun(account?.balance || 0);
};

/** Recipient and amount of a `transfer(address,uint256)` call. null for any other call. */
const decodeTrc20Transfer = (data) => {
    const hex = String(data || "").toLowerCase().replace(/^0x/, "");
    if (!hex.startsWith(TRC20_TRANSFER_SELECTOR) || hex.length < 136) return null;

    // Some wallets leave the 41 prefix inside the padded address, so only its last 20 bytes count.
    const to = hexToTronAddress(hex.slice(32, 72));
    if (!to || !/^[0-9a-f]{64}$/.test(hex.slice(72, 136))) return null;
    return { to, value: BigInt(`0x${hex.slice(72, 136)}`).toString() };
};

/** What one raw transaction moved, whoever is looking at it. */
const readContract = (transaction) => {
    const contract = transaction?.raw_data?.contract?.[0] || {};
    const value = contract.parameter?.value || {};
    const from = toTronAddress(value.owner_address);
    const base = { from, asset: "TRX", assetType: "TRX", decimals: TRX_DECIMALS };

    if (contract.type === "TransferContract") {
        return { ...base, kind: "native", method: "transfer", to: toTronAddress(value.to_address), atomic: String(value.amount || 0) };
    }

    if (contract.type === "TriggerSmartContract") {
        const contractAddress = toTronAddress(value.contract_address);
        const token = TOKENS_BY_CONTRACT.get(contractAddress);
        const transfer = token ? decodeTrc20Transfer(value.data) : null;
        if (transfer) {
            return {
                from,
                kind: "token",
                method: "transfer",
                to: transfer.to,
                atomic: transfer.value,
                asset: token.symbol,
                assetType: contractAddress,
                decimals: token.decimals,
            };
        }
        return { ...base, kind: "call", method: "contract_call", to: contractAddress, atomic: String(value.call_value || 0) };
    }

    return { ...base, kind: "other", method: String(contract.type || "unknown").replace(/Contract$/, ""), to: "", atomic: "0" };
};

const buildRow = ({ hash, block, timestamp, from, to, atomic, decimals, asset, assetType, method, status, feeSun, traffic }, priceOf) => {
    const amount = atomicToDecimalString(atomic, decimals);
    const price = priceOf(asset);
    const fee = trxFromSun(feeSun || 0);

    return {
        _amount: amount,
        age: timestamp ? moment(timestamp).fromNow() : "",
        amount,
        asset,
        assetType,
        block: block ? String(block) : "",
        date: formatDate(timestamp),
        fiatBalance: calculateFiatBalance(amount, price),
        from,
        gas: fee,
        hash,
        method,
        price,
        status,
        timestamp,
        to,
        traffic,
        txnFee: fee,
    };
};

const contractStatus = (transaction) => {
    const result = transaction?.ret?.[0]?.contractRet;
    return result && result !== "SUCCESS" ? "failed" : "success";
};

/**
 * One history out of TronGrid's two lists: transactions the account signed or received in TRX, and
 * TRC20 transfers. A token payment shows up in both, and only the first one has its fee.
 */
const mergeHistory = ({ transactions = [], trc20Transfers = [], address, priceOf }) => {
    const signedByHash = new Map(transactions.map((transaction) => [transaction.txID, transaction]));
    const rows = [];
    const tokenHashes = new Set();

    for (const transfer of trc20Transfers) {
        const contractAddress = transfer.token_info?.address;
        const token = TOKENS_BY_CONTRACT.get(contractAddress);
        // Zero-value transfers can be forged in anyone's name to plant an address in the history.
        if (!token || transfer.type !== "Transfer" || toBigInt(transfer.value) === 0n) continue;

        const signed = signedByHash.get(transfer.transaction_id);
        tokenHashes.add(transfer.transaction_id);
        rows.push(
            buildRow(
                {
                    hash: transfer.transaction_id,
                    block: signed?.blockNumber,
                    timestamp: Number(transfer.block_timestamp) || 0,
                    from: transfer.from,
                    to: transfer.to,
                    atomic: String(transfer.value),
                    decimals: token.decimals,
                    asset: token.symbol,
                    assetType: contractAddress,
                    method: "transfer",
                    status: "success",
                    feeSun: signed?.ret?.[0]?.fee,
                    traffic: transfer.from === address ? "OUT" : "IN",
                },
                priceOf
            )
        );
    }

    for (const transaction of transactions) {
        if (!transaction?.txID || tokenHashes.has(transaction.txID)) continue;

        const movement = readContract(transaction);
        const outgoing = movement.from === address;
        const status = contractStatus(transaction);
        if (!outgoing) {
            // The account also appears in votes, delegations and calls made by others.
            if (movement.kind !== "native" || movement.to !== address) continue;
            if (toBigInt(movement.atomic) < INCOMING_DUST_SUN) continue;
        }

        rows.push(
            buildRow(
                {
                    ...movement,
                    hash: transaction.txID,
                    block: transaction.blockNumber,
                    timestamp: Number(transaction.block_timestamp || transaction.raw_data?.timestamp) || 0,
                    status,
                    feeSun: outgoing ? transaction.ret?.[0]?.fee : 0,
                    traffic: outgoing ? "OUT" : "IN",
                },
                priceOf
            )
        );
    }

    return rows.sort((a, b) => b.timestamp - a.timestamp);
};

/** Pages cover the latest 200 transactions and the latest 200 token transfers of the address. */
const getTransactions = async (params, query = {}) => {
    const address = normalizeTronAddress(params.address);
    const { page, show, offset } = getPageOptions(query);
    // Spam is dropped after the request, so ask for more rows than the page needs.
    const limit = Math.min((offset + show) * 3, PROVIDER_MAX_ROWS);
    const fallback = "tron_transactions_unavailable";

    const [transactions, trc20Transfers, priceOf] = await Promise.all([
        tronGet(`/v1/accounts/${address}/transactions`, { params: { limit, search_internal: false }, fallback }),
        tronGet(`/v1/accounts/${address}/transactions/trc20`, { params: { limit }, fallback }),
        getTronPrices(),
    ]);
    const rows = mergeHistory({ transactions: transactions.data, trc20Transfers: trc20Transfers.data, address, priceOf }).slice(offset, offset + show);

    return {
        pagination: { page: String(page), records: String(rows.length), show: String(show) },
        transactions: rows,
    };
};

const sumFiat = (tokens) => parseFloat(tokens.reduce((sum, token) => sum + token.fiatBalance, 0).toFixed(4));

/** A balance that could not be read is an error, never a zero. The history is optional here. */
const getAddress = async (params) => {
    const address = normalizeTronAddress(params.address);
    const priceOf = await getTronPrices();

    const [{ activated, tokens }, history] = await Promise.all([
        getAssets(address, priceOf),
        getTransactions({ address }, { page: "0", show: String(DEFAULT_PAGE_SIZE) }).catch(() => null),
    ]);
    const native = tokens[0];
    const fiatBalance = sumFiat(tokens);

    return {
        _balance: native.amount,
        _fiatBalance: String(fiatBalance),
        account: { asset: "TRX", fiatBalance: native.fiatBalance, price: native.price },
        activated,
        address,
        balance: native.amount,
        fiatBalance,
        network: "tron",
        tokenHoldings: { balance: String(fiatBalance), total: tokens.length, tokens },
        transactions: history?.transactions || [],
        transactionsUnavailable: !history,
    };
};

const getTokens = async (params, query = {}) => {
    const address = normalizeTronAddress(params.address);
    const { show, offset } = getPageOptions({ show: "100", ...query });
    const { tokens } = await getAssets(address, await getTronPrices());

    return { balance: String(sumFiat(tokens)), total: tokens.length, tokens: tokens.slice(offset, offset + show) };
};

const getPortfolioSummary = async (params) => {
    const address = normalizeTronAddress(params.address);
    const { tokens } = await getAssets(address, await getTronPrices());
    const [native, ...others] = tokens;

    return {
        address,
        lastUpdated: new Date().toISOString(),
        tokenCount: others.length,
        tokens: others,
        totalPortfolioValue: sumFiat(tokens).toFixed(2),
        totalTokenValue: sumFiat(others).toFixed(2),
        trxBalance: native.amount,
        trxPrice: native.price,
        trxValue: native.fiatBalance.toFixed(2),
    };
};

/** Token transfers of the curated contracts recorded in the receipt. */
const readTransferLogs = (receipt, priceOf) =>
    (receipt?.log || []).flatMap((log) => {
        const token = TOKENS_BY_CONTRACT.get(hexToTronAddress(log.address));
        if (!token || log.topics?.[0] !== TRC20_TRANSFER_TOPIC || log.topics.length < 3 || !/^[0-9a-f]{64}$/i.test(log.data || "")) return [];

        const amount = atomicToDecimalString(BigInt(`0x${log.data}`).toString(), token.decimals);
        return [
            {
                amount,
                fiatAmount: calculateFiatBalance(amount, priceOf(token.symbol)),
                from: hexToTronAddress(log.topics[1].slice(-40)),
                icon: token.image,
                network: "tron",
                symbol: token.symbol,
                to: hexToTronAddress(log.topics[2].slice(-40)),
                token: token.name,
            },
        ];
    });

const getTransactionStatus = async (params) => {
    const hash = normalizeTransactionHash(params.id);
    const fallback = "tron_transaction_unavailable";
    const [transaction, receipt, priceOf] = await Promise.all([
        tronPost("/wallet/gettransactionbyid", { value: hash }, { fallback }),
        tronPost("/wallet/gettransactioninfobyid", { value: hash }, { fallback }),
        getTronPrices(),
    ]);
    if (!transaction.txID) throw tronError("tron_transaction_not_found", 404);

    const movement = readContract(transaction);
    const mined = Boolean(receipt.blockNumber);
    const failed = contractStatus(transaction) === "failed" || receipt.result === "FAILED";
    const timestamp = Number(receipt.blockTimeStamp || transaction.raw_data?.timestamp) || 0;
    const amount = atomicToDecimalString(movement.atomic, movement.decimals);
    const fee = trxFromSun(receipt.fee || 0);

    return {
        // Same fields as the EVM detail, which is what the extension reads.
        id: hash,
        hash,
        from: movement.from,
        to: movement.to,
        block: mined ? String(receipt.blockNumber) : "",
        status: failed ? "failed" : mined ? "success" : "pending",
        amount,
        symbol: movement.asset,
        network: "tron",
        image: TOKENS_BY_CONTRACT.get(movement.assetType)?.image || TRX_LOGO,
        date: formatDate(timestamp),
        timestamp: timestamp ? String(Math.floor(timestamp / 1000)) : "",
        age: timestamp ? moment(timestamp).fromNow() : "",
        transactionFee: fee,
        transactionFeeFiat: String(calculateFiatBalance(fee, priceOf("TRX"))),
        fiatAmount: calculateFiatBalance(amount, priceOf(movement.asset)),
        gasPrice: "",
        gwei: "",
        observation: "",
        transactionType: ["native", "token"].includes(movement.kind) ? "transfer" : "call",
        tokensTransferred: readTransferLogs(receipt, priceOf),
        energy: String(receipt.receipt?.energy_usage_total || 0),
        bandwidth: String(receipt.receipt?.net_usage || 0),
    };
};

const FEE_PARAMETERS = {
    getEnergyFee: "energyPrice",
    getTransactionFee: "bandwidthPrice",
    getFreeNetLimit: "freeBandwidthPerDay",
    getCreateNewAccountFeeInSystemContract: "accountActivationFee",
};
const FEE_TTL_MS = 10 * 60 * 1000;
let cachedFees = null;

/** Prices the network charges now, in sun. They change by vote: energy went from 420 to 100. */
const getGasTracker = async () => {
    if (cachedFees && Date.now() - cachedFees.at < FEE_TTL_MS) return cachedFees.value;

    const body = await tronGet("/wallet/getchainparameters", { fallback: "tron_fees_unavailable" });
    const value = { unit: "sun" };
    for (const { key, value: amount } of body.chainParameter || []) {
        if (FEE_PARAMETERS[key]) value[FEE_PARAMETERS[key]] = String(amount || 0);
    }
    if (!value.energyPrice || !value.bandwidthPrice) throw tronError("tron_fees_unavailable", 502);

    cachedFees = { at: Date.now(), value };
    return value;
};

module.exports = {
    decodeTrc20Transfer,
    getAddress,
    getGasTracker,
    getNativeBalance,
    getPortfolioSummary,
    getTokens,
    getTransactionStatus,
    getTransactions,
    mergeHistory,
};
