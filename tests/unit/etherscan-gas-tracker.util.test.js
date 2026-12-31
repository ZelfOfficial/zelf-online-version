const fs = require("fs");
const http = require("http");
const path = require("path");
const {
	mapGasOracleToTrackerShape,
	weiHexToGwei,
	gasTrackerFromNetworkGwei,
} = require("../../Repositories/etherscan/modules/etherscan-gas-tracker.util");
const { resolveEtherscanApiKey } = require("../../Repositories/etherscan/modules/evm-transaction-list.util");

const ROOT = path.resolve(__dirname, "../..");

describe("etherscan-gas-tracker.util", () => {
	describe("mapGasOracleToTrackerShape", () => {
		it("maps Etherscan gas oracle result to wallet-compatible shape", () => {
			const result = {
				SafeGasPrice: "12",
				ProposeGasPrice: "15",
				FastGasPrice: "18",
				suggestBaseFee: "10.5",
			};

			const out = mapGasOracleToTrackerShape(result);

			expect(out.low.gwei).toBe("12");
			expect(out.average.gwei).toBe("15");
			expect(out.high.gwei).toBe("18");
			expect(out.average.base).toBe("10.5");
			expect(out.featuredActions).toEqual([]);
			expect(parseFloat(out.average.priority)).toBeCloseTo(4.5, 5);
		});

		it("returns null when ProposeGasPrice is missing", () => {
			expect(mapGasOracleToTrackerShape({ SafeGasPrice: "1" })).toBeNull();
			expect(mapGasOracleToTrackerShape(null)).toBeNull();
		});
	});

	describe("weiHexToGwei", () => {
		it("converts hex wei to gwei", () => {
			expect(weiHexToGwei("0x3b9aca00")).toBe(1);
		});

		it("throws on invalid input", () => {
			expect(() => weiHexToGwei("0x0")).toThrow("invalid_eth_gasPrice");
			expect(() => weiHexToGwei("not-hex")).toThrow("invalid_eth_gasPrice");
		});
	});

	describe("gasTrackerFromNetworkGwei", () => {
		it("builds low / average / high from network gwei", () => {
			const out = gasTrackerFromNetworkGwei(25.4);

			expect(out.average.gwei).toBe("26");
			expect(parseInt(out.low.gwei, 10)).toBeLessThanOrEqual(parseInt(out.average.gwei, 10));
			expect(parseInt(out.high.gwei, 10)).toBeGreaterThanOrEqual(parseInt(out.average.gwei, 10));
		});
	});

	describe("resolveEtherscanApiKey", () => {
		const prevEtherscanKey = process.env.ETHERSCAN_API_KEY;
		const prevInfuraKey = process.env.INFURA_APIKEY;

		afterEach(() => {
			if (prevEtherscanKey === undefined) delete process.env.ETHERSCAN_API_KEY;
			else process.env.ETHERSCAN_API_KEY = prevEtherscanKey;
			if (prevInfuraKey === undefined) delete process.env.INFURA_APIKEY;
			else process.env.INFURA_APIKEY = prevInfuraKey;
		});

		it("returns ETHERSCAN_API_KEY when it is set", () => {
			process.env.ETHERSCAN_API_KEY = "etherscan-live-key";
			process.env.INFURA_APIKEY = "infura-should-be-ignored";
			expect(resolveEtherscanApiKey()).toBe("etherscan-live-key");
		});

		it("does not fall back to INFURA_APIKEY when ETHERSCAN_API_KEY is unset", () => {
			delete process.env.ETHERSCAN_API_KEY;
			process.env.INFURA_APIKEY = "infura-should-be-ignored";
			expect(resolveEtherscanApiKey()).toBe("");
		});

		it("returns an empty string when ETHERSCAN_API_KEY is missing or blank", () => {
			delete process.env.ETHERSCAN_API_KEY;
			expect(resolveEtherscanApiKey()).toBe("");
			process.env.ETHERSCAN_API_KEY = "   ";
			expect(resolveEtherscanApiKey()).toBe("");
		});
	});

	describe("INFURA_APIKEY leftovers", () => {
		const filesThatMustNotReadInfura = [
			"Core/config.js",
			"Core/rpc-upstreams.js",
			"Repositories/etherscan/modules/etherscan-scrapping.module.js",
			"Repositories/etherscan/modules/etherscan.module.js",
			"Repositories/etherscan/modules/evm-transaction-list.util.js",
			".env.example",
			"tests/config/test.config.js",
		];

		it.each(filesThatMustNotReadInfura)("%s does not reference INFURA_APIKEY", (relativePath) => {
			const contents = fs.readFileSync(path.join(ROOT, relativePath), "utf8");
			expect(contents).not.toMatch(/INFURA_APIKEY/);
		});

		it("config.etherscan.apiKey is sourced from ETHERSCAN_API_KEY only", () => {
			const contents = fs.readFileSync(path.join(ROOT, "Core/config.js"), "utf8");
			expect(contents).toMatch(/apiKey:\s*process\.env\.ETHERSCAN_API_KEY/);
			expect(contents).not.toMatch(/INFURA_APIKEY/);
		});
	});

	describe("getGasTracker key selection", () => {
		const originalEnv = {};
		const servers = [];

		const listen = (handler) =>
			new Promise((resolve) => {
				const server = http.createServer(handler);
				server.listen(0, "127.0.0.1", () => {
					const { port } = server.address();
					servers.push(server);
					resolve(`http://127.0.0.1:${port}`);
				});
			});

		beforeEach(() => {
			originalEnv.ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY;
			originalEnv.INFURA_APIKEY = process.env.INFURA_APIKEY;
			originalEnv.ETH_MAINNET_RPC_URL = process.env.ETH_MAINNET_RPC_URL;
			originalEnv.ETHERSCAN_V2_API = process.env.ETHERSCAN_V2_API;
		});

		afterEach(async () => {
			for (const [key, value] of Object.entries(originalEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await Promise.all(
				servers.splice(0).map(
					(server) =>
						new Promise((resolve, reject) => {
							server.close((err) => (err ? reject(err) : resolve()));
						})
				)
			);
		});

		it("sends ETHERSCAN_API_KEY to the gas oracle and ignores INFURA_APIKEY", async () => {
			const etherscanHits = [];
			process.env.ETHERSCAN_V2_API = await listen((req, res) => {
				const url = new URL(req.url, "http://127.0.0.1");
				etherscanHits.push(url.searchParams.get("apikey"));
				res.setHeader("Content-Type", "application/json");
				res.end(
					JSON.stringify({
						status: "1",
						result: {
							SafeGasPrice: "12",
							ProposeGasPrice: "15",
							FastGasPrice: "18",
							suggestBaseFee: "10.5",
						},
					})
				);
			});
			process.env.ETHERSCAN_API_KEY = "etherscan-live-key";
			process.env.INFURA_APIKEY = "infura-should-be-ignored";
			delete process.env.ETH_MAINNET_RPC_URL;

			const { getGasTracker } = require("../../Repositories/etherscan/modules/etherscan-scrapping.module");
			const data = await getGasTracker({});

			expect(etherscanHits).toEqual(["etherscan-live-key"]);
			expect(data.average.gwei).toBe("15");
		});

		it("skips the gas oracle when ETHERSCAN_API_KEY is unset even if INFURA_APIKEY is set", async () => {
			const etherscanHits = [];
			let rpcHits = 0;
			process.env.ETHERSCAN_V2_API = await listen((req, res) => {
				etherscanHits.push(req.url);
				res.statusCode = 500;
				res.end("should-not-be-called");
			});
			process.env.ETH_MAINNET_RPC_URL = await listen((req, res) => {
				rpcHits += 1;
				req.resume();
				req.on("end", () => {
					res.setHeader("Content-Type", "application/json");
					res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x3b9aca00" }));
				});
			});
			delete process.env.ETHERSCAN_API_KEY;
			process.env.INFURA_APIKEY = "infura-should-be-ignored";

			const { getGasTracker } = require("../../Repositories/etherscan/modules/etherscan-scrapping.module");
			const data = await getGasTracker({});

			expect(etherscanHits).toEqual([]);
			expect(rpcHits).toBe(1);
			expect(data.average.gwei).toBe("1");
		});
	});
});
