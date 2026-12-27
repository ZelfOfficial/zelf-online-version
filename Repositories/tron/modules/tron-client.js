const config = require("../../../Core/config");
const { getCleanInstance } = require("../../../Core/axios");
const { isTronAddress } = require("./tron-address.util");

const tronError = (message, status) => {
    const error = new Error(message);
    error.status = status;
    return error;
};

const normalizeTronAddress = (value) => {
    const address = String(value || "").trim();
    if (!isTronAddress(address)) throw tronError("tron_address_invalid", 400);
    return address;
};

const normalizeTransactionHash = (value) => {
    const hash = String(value || "")
        .trim()
        .toLowerCase()
        .replace(/^0x/, "");
    if (!/^[a-f0-9]{64}$/.test(hash)) throw tronError("tron_transaction_hash_invalid", 400);
    return hash;
};

/** The provider's own message and URL stay in the server; the client gets a fixed code. */
const toTronUpstreamError = (exception, fallback) => {
    const upstreamStatus = exception?.response?.status;
    if (["ECONNABORTED", "ETIMEDOUT"].includes(exception?.code)) return tronError(fallback, 504);
    if (upstreamStatus === 429 || upstreamStatus === 403) return tronError(fallback, 503);
    return tronError(fallback, 502);
};

const tronRequest = async (method, path, { params, data, fallback = "tron_upstream_error" } = {}) => {
    const { apiUrl, apiKey, timeoutMs } = config.tron;

    try {
        const response = await getCleanInstance(timeoutMs).request({
            baseURL: apiUrl,
            url: path,
            method,
            params,
            data,
            headers: {
                Accept: "application/json",
                ...(apiKey ? { "TRON-PRO-API-KEY": apiKey } : {}),
            },
        });
        const body = response.data;
        // Both API families can answer 200 with an error in the body.
        if (!body || typeof body !== "object" || body.success === false || body.Error) {
            throw new Error(body?.error || body?.Error || "unexpected_body");
        }
        return body;
    } catch (exception) {
        console.error("Tron provider:", path.split("/").slice(0, 3).join("/"), exception?.response?.status || exception?.code || exception?.message);
        throw toTronUpstreamError(exception, fallback);
    }
};

const tronGet = (path, options) => tronRequest("get", path, options);
const tronPost = (path, data, options) => tronRequest("post", path, { ...options, data });

module.exports = {
    normalizeTransactionHash,
    normalizeTronAddress,
    toTronUpstreamError,
    tronError,
    tronGet,
    tronPost,
};
