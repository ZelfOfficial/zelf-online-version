const config = require("../../../Core/config");
const { getCleanInstance } = require("../../../Core/axios");
const { resolveEtherscanApiKey } = require("./etherscan-gas-tracker.util");
const instance = getCleanInstance(30000);
const etherscanV2Api = () => process.env.ETHERSCAN_V2_API || "https://api.etherscan.io/v2/api";

const etherscanApiKey = () => resolveEtherscanApiKey();

/**
 * @param {*} params
 */

const getBalance = async (params) => {
	const { data } = await instance.get(
		`${config.etherscan.urlEtherscan}?module=account&action=balance&address=${params.address}&tag=latest&apikey=${etherscanApiKey()}`
	);

	return { balance: data.result };
};

const getBlocke = async () => {
	const { data } = await instance.get(`${config.etherscan.urlEtherscan}?module=proxy&action=eth_blockNumber&apikey=${etherscanApiKey()}`);

	const decimalNumber = parseInt(data.result, 16);
	return { blockNumber: decimalNumber };
};

/**
 * @param {*} params
 */

const getTransactions = async (params) => {
	const { data } = await instance.get(
		`${config.etherscan.urlEtherscan}?module=account&address=${params.address}&offset=40&sort=desc&action=tokentx&tag=latest&page=1&apikey=${etherscanApiKey()}`
	);

	return { transactions: data.result };
};

const getTokentx = async (params) => {
	let { data } = await instance.get(
		`${config.etherscan.urlEtherscan}?module=account&action=tokentx&address=${params.address}&startblock=0&endblock=99999999&sort=asc&apikey=${etherscanApiKey()}`
	);

	return { tokentx: data.result };
};

const getGasTracker = async () => {
	const apiKey = etherscanApiKey();
	if (!apiKey) {
		const error = new Error("etherscan_api_key_missing");
		error.status = 503;
		throw error;
	}

	const { data } = await instance.get(etherscanV2Api(), {
		params: {
			chainid: 1,
			module: "gastracker",
			action: "gasoracle",
			apikey: apiKey,
		},
	});

	return data.result;
};

module.exports = {
	getTransactions,
	getGasTracker,
	getBalance,
	getTokentx,
	getBlocke,
};
