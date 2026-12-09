const { getCleanInstance } = require("../../../Core/axios");
const instance = getCleanInstance(30000);
const { generateRandomUserAgent } = require("../../../Core/helpers");
const oklink = require("./oklink");
const solscan = require("./solscan");
const solanaSourceA = require("./solana-source-a-rpc.module");
const moment = require("moment");
const { getTickerPrice } = require("../../binance/modules/binance.module");
const { summarizeParsedTransaction } = require("./solana-tx-summary");
const { getKnownSplDisplay } = require("./solana-spl-known-metadata");

const LAMPORTS_PER_SOL = 1e9;

/**
 * oklink raspa el sitio de OKLink con selectores de CSS. Cuando la pagina cambia (o
 * bloquea el raspado) devuelve saldo 0 y sin tokens para billeteras que si tienen
 * fondos, que es lo que reportaron los clientes. En ese caso se lee el nodo.
 */
const looksEmpty = (response) =>
	!response || (!parseFloat(response.balance) && !(response.tokenHoldings?.tokens || []).some((token) => parseFloat(token.amount)));

const resolveDefaultSourceAddress = async (params) => {
	let sourceAResult = null;

	try {
		sourceAResult = await solanaSourceA.getAddress(params);
		if (!looksEmpty(sourceAResult)) {
			return { response: sourceAResult, source: "sourceA" };
		}
	} catch (e) {
		console.error("solana sourceA getAddress:", e?.message || e);
	}

	try {
		const solscanResponse = await solscan.getAddress(params);
		if (!looksEmpty(solscanResponse)) {
			return { response: solscanResponse, source: "solscan" };
		}
	} catch (e) {
		console.error("solana solscan getAddress:", e?.message || e);
	}

	// El nodo respondio sin error: un saldo en cero ahi es real (billetera nueva o vacia), no una
	// mentira del raspado. Solo se devuelve cuando ninguna otra fuente aporto fondos.
	if (sourceAResult) {
		return { response: sourceAResult, source: "sourceA" };
	}

	try {
		const nativeOnly = await solanaSourceA.getNativeBalanceSummary(params);
		if (nativeOnly) {
			return {
				response: { ...nativeOnly, tokensIncomplete: true },
				source: "sourceA_native",
			};
		}
	} catch (e) {
		console.error("solana sourceA getNativeBalanceSummary:", e?.message || e);
	}

	return { response: null, source: null };
};

/**
 * @param {*} params
 */
const getAddress = async (params) => {
	let response;
	let source;

	switch (params.source) {
		case "sourceA":
			try {
				response = await solanaSourceA.getAddress(params);
				source = response ? "sourceA" : null;
			} catch (e) {
				console.error("solana sourceA getAddress:", e?.message || e);
				response = null;
				source = null;
			}
			break;
		case "solscan":
			response = await solscan.getAddress(params);
			source = "solscan";
			break;
		case "oklink": {
			const picked = await resolveDefaultSourceAddress(params);
			response = picked.response;
			source = picked.source;
			break;
		}
		default: {
			const picked = await resolveDefaultSourceAddress(params);
			response = picked.response;
			source = picked.source;
			break;
		}
	}

	if (!response) {
		const error = new Error("solana_balance_unavailable");
		error.status = 502;
		throw error;
	}

	// Add source to response if response exists
	if (response) {
		response.source = source;
	}

	return response;
};

/**
 * get transaction status
 * @param {Object} params
 */
const getTokens = async (params, query) => {
	const source = params.source || query?.source;
	if (source === "sourceA") {
		try {
			return await solanaSourceA.getTokens(params, query);
		} catch (e) {
			console.error("solana sourceA getTokens:", e?.message || e);
			return null;
		}
	}
	try {
		const tokens = await solanaSourceA.getTokens(params, query);
		if (tokens) return tokens;
	} catch (e) {
		console.error("solana sourceA getTokens:", e?.message || e);
	}
	try {
		const tokens = await solscan.getTokens(params, query);
		if (tokens) return tokens;
	} catch (e) {
		console.error("solana solscan getTokens:", e?.message || e);
	}
	console.error("solana getTokens: providers returned no token list");
	return { total: 0, balance: 0, fiatBalance: 0, tokens: [] };
};

const accountKey = (key) => (typeof key === "string" ? key : key?.pubkey || "");

const transactionError = (code, status) => {
	const error = new Error(code);
	error.status = status;
	return error;
};

/**
 * Datos complementarios de OKLink (logo, simbolo, acciones internas). Son opcionales:
 * cuando OKLink rechaza la consulta, el detalle se arma solo con lo que devuelve el nodo.
 */
const getOklinkMainAction = async (params, query) => {
	try {
		const result = await oklink.getTransaction(params, query);
		return Array.isArray(result) ? result[0] || null : null;
	} catch (e) {
		console.error("solana oklink getTransaction:", e?.message || e);
		return null;
	}
};

const getSolPrice = async () => {
	try {
		const { price } = await getTickerPrice({ symbol: "SOL" });
		return Number(price) || 0;
	} catch (e) {
		return 0;
	}
};

/**
 * Detalle de una transaccion de Solana. La fuente principal es el nodo (NaaS, con el RPC de
 * respaldo); OKLink solo agrega datos de presentacion cuando responde.
 * @param {Object} params
 * @param {Object} [query]
 */
const getTransaction = async (params, query) => {
	let tx;

	try {
		tx = await solanaSourceA.getParsedTransaction(params.id);
	} catch (e) {
		console.error("solana getTransaction rpc:", e?.message || e);
		throw transactionError("SOLANA_TRANSACTION_UNAVAILABLE", 502);
	}

	if (!tx?.meta) throw transactionError("SOLANA_TRANSACTION_NOT_FOUND", 404);

	const [txData, price] = await Promise.all([getOklinkMainAction(params, query), getSolPrice()]);

	const tokens = txData?.innerMainAction?.innerMainAction || [];

	const keys = (tx.transaction?.message?.accountKeys || []).map(accountKey);
	const feePayer = keys[0] || "";
	const summary = summarizeParsedTransaction(tx, feePayer);

	const timestamp = tx.blockTime != null ? tx.blockTime.toString() : "";
	const date = timestamp ? moment.unix(Number(timestamp)) : null;
	const fee = Number(tx.meta.fee || 0) / LAMPORTS_PER_SOL;

	const amount = txData?.lamports ?? summary?.amount ?? 0;
	const symbol = txData?.symbol || summary?.asset || "SOL";
	const isSol = symbol === "SOL";

	const tokensTransferred = tokens.length
		? formatSolanaTransfers(tokens)
		: summary?.tokenMint
			? [
					{
						amount: summary.amount.toString(),
						from: summary.from,
						icon: getKnownSplDisplay(summary.tokenMint)?.image || "",
						network: "solana",
						symbol: summary.asset,
						to: summary.to,
						token: getKnownSplDisplay(summary.tokenMint)?.name || summary.asset,
					},
				]
			: [];

	return {
		_status: tx.meta.status,
		age: date ? date.fromNow() : "",
		amount,
		block: tx.slot?.toString(),
		date: date ? date.format("YYYY-MM-DD HH:mm:ss") : "",
		fiatAmount: isSol ? Number(amount) * price : 0,
		from: txData?.from || summary?.from || feePayer,
		hash: params.id,
		id: params.id,
		image: txData?.logoUrl,
		network: "solana",
		status: tx.meta.err == null ? "Success" : "Failed",
		symbol,
		timestamp,
		to: txData?.to || summary?.to || "",
		tokensTransferred,
		transactionFee: fee.toString(),
		transactionFeeFiat: (fee * price).toString(),
		transactionType: tokens.length ? "swap" : "transfer",
	};
};

const getTransactions = async (params, query) => {
	const source = params.source || query?.source;
	if (source === "sourceA") {
		try {
			return await solanaSourceA.getTransactions(params, query);
		} catch (e) {
			console.error("solana sourceA getTransactions:", e?.message || e);
			return null;
		}
	}
	try {
		const transactions = await solanaSourceA.getTransactions(params, query);
		if (transactions) return transactions;
	} catch (e) {
		console.error("solana sourceA getTransactions:", e?.message || e);
	}
	try {
		const transactions = await solscan.getTransfers(params, query);
		if (transactions) return transactions;
	} catch (e) {
		console.error("solana solscan getTransactions:", e?.message || e);
	}
	console.error("solana getTransactions: providers returned no transaction list");
	return {
		pagination: { records: "0", pages: query?.page || 0, page: query?.page || 0 },
		transactions: [],
	};
};

function formatSolanaTransfers(transfers) {
	return transfers.map((tx) => ({
		amount: tx.value.toString(),
		from: tx.from,
		icon: tx.logoUrl,
		network: "solana",
		symbol: tx.symbol || "SOL",
		to: tx.to,
		token: tx.tokenName || "Wrapped SOL",
	}));
}

const getGasTracker = async () => {
	try {
		const { data } = await instance.get(`${endpoint}/common/sol-market?tokenAddress=So11111111111111111111111111111111111111112`, {
			headers: {
				cookie: "__cf_bm=6Nb_BhzZtOdGxVrRrnJoN83pN6rfOtlvuRxjI90nJ0E-1728040658-1.0.1.1-wWYmBJNnH55RvNIFlxo41XFAhHH4kt68pEvyR2fW2Zb_6hVNARhlKxBPCqoZQ_ZhtRQjCeFp6vReppgZbEYgbw; cf_clearance=ibbR6Iox6IDDq4r5WTmuKO0tkKPcwv8GloL.CCp7V3w-1728040665-1.2.1.1-Ef84Taqzk5aSmCiHV321WYtxUv7EIDJTG0SDgp4J.kjIs6gG9J7GVpSV9HE12tuH7xN5vtzdNt1sm6dOee1c20DQO2Lqd.rymeTv.0g340.1jEjK1BnkO4QUlkmEWdbBHzBOc43akGgAef7InJnNEKcg2eO5dPLXT0waBuDCHTs1VMJWBHhfeAE9jZz4C.pPKJKtUDvCyqvR.KRlokRlHo_gnzTVUQDawAtgdLimOOWAK5huvgGQURDoHngS1E5ne03ScjMqfL9HGKME7wXjsK1M9v6zX0WjGMiRDiXkMX3H8oZieb0wyG.j.UKR7jS3K9ElZYtMaZ2kTH1dRJ2DW13.4Q.H3Q.RZlc7Bv3a9FEKf79.2TUxXaiGtKqFH9IbCrPVxFCQ09YxgSp_U0H0AA; _ga=GA1.1.1401977830.1728040664; _ga_PS3V7B7KV0=GS1.1.1728040664.1.1.1728040689.0.0.0; __cf_bm=Mz6cAvTNjPAeUi30bGhjWOHzNal5QLqwS2T6omWu3c8-1728267695-1.0.1.1-oPl.fRzgy_UIvX86I4hXorbEOT5HKcOEAxcTsfbsYnUgtBpIH.Cck88Gm0KcosZyt6sRto_BNTjyJegI2oYryQ",
				"if-none-match": 'W/"622-Ukdydv8vKaxhKj3QjdlU5A1PS9k"',
				origin: "https://solscan.io",
				priority: "u=1, i",
				referer: "https://solscan.io/",
				"sol-aut": "uommLFJFHe0I=7pB9dls0fKSHLSixPco",
				"user-agent": generateRandomUserAgent(),
			},
		});

		return data.data;
	} catch (error) {
		return null;
	}
};

module.exports = {
	getAddress,
	getTokens,
	getTransaction,
	getTransactions,
	getGasTracker,
};
