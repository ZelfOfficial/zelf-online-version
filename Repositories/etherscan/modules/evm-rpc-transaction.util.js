const moment = require("moment");

/**
 * Detalle de una transaccion EVM leido solo del nodo (JSON-RPC), sin explorers ni raspado.
 *
 * Se usa en las rutas `GET .../transaction/:id` de las cadenas EVM que antes dependian del sitio
 * web de OKLink. La respuesta es compatible con dos lectores:
 *  - `TransactionDetailModel` de la extension (id, hash, from, to, block, status, amount, symbol,
 *    network, date, timestamp, transactionFee, ...), igual que el detalle de Polygon.
 *  - los campos que devolvia el camino anterior de OKLink (blockNumber, gas, gasPrice, nonce,
 *    input, transactionIndex, value, fee, confirmations, timestamp).
 */

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const toBigInt = (hex) => {
	try {
		return BigInt(hex || "0x0");
	} catch (_) {
		return 0n;
	}
};

/** Wei (BigInt) a decimal string sin perdida de precision. */
const formatUnits = (value, decimals = 18) => {
	const negative = value < 0n;
	const abs = negative ? -value : value;
	const base = 10n ** BigInt(decimals);
	const whole = abs / base;
	const fraction = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
	return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
};

const statusFromReceipt = (receipt) => {
	if (!receipt || !receipt.blockNumber) return "pending";
	return receipt.status === "0x1" ? "success" : "failed";
};

/**
 * Llamada JSON-RPC sobre cualquier cliente HTTP con la forma `post(url, body, config)`.
 * Devuelve `result` (o null) y lanza cuando el nodo responde con `error`.
 * @param {Function} post
 * @param {string} url
 * @param {{ timeout?: number }} [options]
 */
const makeRpcCall = (post, url, { timeout = 8000 } = {}) => async (method, params) => {
	const { data } = await post(url, { jsonrpc: "2.0", id: 1, method, params }, { headers: { "Content-Type": "application/json" }, timeout });
	if (data?.error) throw new Error(data.error.message || `${method}_failed`);
	return data?.result ?? null;
};

/**
 * Lee del nodo la transaccion, su recibo, la marca de tiempo del bloque y la altura actual.
 * @returns {Promise<{ tx: Object, receipt: Object|null, mined: boolean, blockNumber: number, timestamp: number, latestBlock: number }|null>}
 */
const fetchEvmTransactionParts = async (rpcCall, hash) => {
	if (typeof hash !== "string" || !TX_HASH_RE.test(hash)) return null;

	const [tx, receipt] = await Promise.all([rpcCall("eth_getTransactionByHash", [hash]), rpcCall("eth_getTransactionReceipt", [hash])]);

	if (!tx) return null;

	const mined = Boolean(receipt && receipt.blockNumber);
	const blockNumber = mined ? parseInt(receipt.blockNumber, 16) : 0;

	let timestamp = 0;
	let latestBlock = 0;
	if (mined) {
		const [blockResult, latestResult] = await Promise.all([
			rpcCall("eth_getBlockByNumber", [receipt.blockNumber, false]).catch(() => null),
			rpcCall("eth_blockNumber", []).catch(() => null),
		]);
		timestamp = blockResult?.timestamp ? parseInt(blockResult.timestamp, 16) : 0;
		latestBlock = latestResult ? parseInt(latestResult, 16) : 0;
	}

	return { tx, receipt, mined, blockNumber, timestamp, latestBlock };
};

/**
 * @param {Object} options
 * @param {(method: string, params: Array) => Promise<any>} options.rpcCall - devuelve `result` o lanza
 * @param {string} options.hash
 * @param {string} options.network - "optimism", "arbitrum", "base", "sonic", "ethereum"
 * @param {string} options.symbol - simbolo nativo
 * @param {number} [options.price] - precio USD del activo nativo (0 si no se conoce)
 * @param {string} [options.image]
 * @returns {Promise<Object|null>} null cuando el nodo no conoce la transaccion
 */
const buildEvmTransactionDetail = async ({ rpcCall, hash, network, symbol, price = 0, image = "" }) => {
	const parts = await fetchEvmTransactionParts(rpcCall, hash);

	if (!parts) return null;

	const { tx, receipt, mined, blockNumber, timestamp, latestBlock } = parts;

	const gasUsed = toBigInt(receipt?.gasUsed);
	const gasPriceWei = toBigInt(receipt?.effectiveGasPrice || tx.gasPrice);
	const feeWei = gasUsed * gasPriceWei;
	const value = formatUnits(toBigInt(tx.value));
	const fee = formatUnits(feeWei);
	const gwei = formatUnits(gasPriceWei, 9);
	const usd = Number(price) || 0;
	const date = timestamp ? moment.unix(timestamp).utc() : null;
	const hasInput = typeof tx.input === "string" && tx.input !== "0x";
	const status = statusFromReceipt(receipt);

	return {
		// Lector de la extension (TransactionDetailModel)
		id: hash,
		hash,
		from: tx.from || "",
		to: tx.to || "",
		block: mined ? String(blockNumber) : "",
		status,
		amount: value,
		symbol,
		network,
		image,
		date: date ? date.format("YYYY-MM-DD HH:mm:ss") : "",
		timestamp: timestamp ? String(timestamp) : "",
		age: date ? date.fromNow() : "",
		transactionFee: fee,
		transactionFeeFiat: (Number(fee) * usd).toString(),
		fiatAmount: Number(value) * usd,
		gasPrice: gwei,
		gwei,
		observation: "",
		transactionType: hasInput ? "call" : "transfer",
		tokensTransferred: [],
		// Campos del camino anterior (OKLink)
		blockNumber: mined ? blockNumber : null,
		confirmations: mined && latestBlock >= blockNumber ? latestBlock - blockNumber + 1 : 0,
		gas: receipt?.gasUsed ? gasUsed.toString() : "0",
		input: tx.input || "0x",
		nonce: tx.nonce != null ? String(parseInt(tx.nonce, 16)) : "0",
		transactionIndex: tx.transactionIndex != null ? String(parseInt(tx.transactionIndex, 16)) : "0",
		value,
		fee,
	};
};

module.exports = { buildEvmTransactionDetail, fetchEvmTransactionParts, makeRpcCall, toBigInt, formatUnits, statusFromReceipt, TX_HASH_RE };
