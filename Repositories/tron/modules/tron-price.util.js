const { getCleanInstance } = require("../../../Core/axios");

/**
 * USD prices for the tokens in `data/common-tokens.json`.
 *
 * Only a market quote is used. A token without one is "0" and its balance is still shown.
 * USDC and USDJ stay out on purpose: their Tron versions were discontinued and no longer
 * trade at 1 USD (0.53 and 0.45 on 2026-12-27), and the listed tickers quote other chains.
 */
const BINANCE_SYMBOLS = {
    TRXUSDT: "TRX",
    JSTUSDT: "JST",
    SUNUSDT: "SUN",
    BTTCUSDT: "BTT",
    WINUSDT: "WIN",
    TUSDUSDT: "TUSD",
};

const COINGECKO_IDS = {
    tron: "TRX",
    just: "JST",
    "sun-token": "SUN",
    bittorrent: "BTT",
    wink: "WIN",
    "true-usd": "TUSD",
    usdd: "USDD",
    apenft: "NFT",
};

const BINANCE_TTL_MS = 60 * 1000;
/** CoinGecko without a key refuses frequent calls. */
const COINGECKO_TTL_MS = 10 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 30 * 1000;

const instance = getCleanInstance(5000);

const decimalPrice = (value) => {
    const price = Number(value);
    if (!Number.isFinite(price) || price <= 0) return null;
    const text = String(value);
    return /e/i.test(text) ? price.toFixed(18).replace(/0+$/, "") : text;
};

const fetchBinance = async () => {
    const { data } = await instance.get("https://api.binance.com/api/v3/ticker/price", {
        params: { symbols: JSON.stringify(Object.keys(BINANCE_SYMBOLS)) },
    });
    return Object.fromEntries((data || []).map((row) => [BINANCE_SYMBOLS[row.symbol], decimalPrice(row.price)]));
};

const fetchCoinGecko = async () => {
    const { data } = await instance.get("https://api.coingecko.com/api/v3/simple/price", {
        params: { ids: Object.keys(COINGECKO_IDS).join(","), vs_currencies: "usd" },
    });
    return Object.fromEntries(Object.entries(data || {}).map(([id, quote]) => [COINGECKO_IDS[id], decimalPrice(quote?.usd)]));
};

/** Keeps the last good quotes when a refresh fails, and shares one request between callers. */
const createSource = (label, ttlMs, load) => {
    const state = { prices: {}, refreshAt: 0, pending: null };

    return async () => {
        if (Date.now() < state.refreshAt) return state.prices;
        if (!state.pending) {
            state.pending = load()
                .then((prices) => {
                    for (const [symbol, price] of Object.entries(prices)) if (price) state.prices[symbol] = price;
                    state.refreshAt = Date.now() + ttlMs;
                })
                .catch((error) => {
                    console.error(`Tron ${label} price:`, error?.response?.status || error?.message);
                    state.refreshAt = Date.now() + RETRY_AFTER_FAILURE_MS;
                })
                .finally(() => {
                    state.pending = null;
                });
        }
        await state.pending;
        return state.prices;
    };
};

const createPriceReader = () => {
    const binance = createSource("Binance", BINANCE_TTL_MS, fetchBinance);
    const coinGecko = createSource("CoinGecko", COINGECKO_TTL_MS, fetchCoinGecko);

    /** @returns {Promise<(symbol: string) => string>} price lookup for this request */
    return async () => {
        const [primary, secondary] = await Promise.all([binance(), coinGecko()]);
        return (symbol) => {
            if (symbol === "USDT") return "1";
            const key = symbol === "WTRX" ? "TRX" : symbol;
            return primary[key] || secondary[key] || "0";
        };
    };
};

module.exports = {
    createPriceReader,
    getTronPrices: createPriceReader(),
};
