const Module = require("../modules/tron-scrapping.module");
const { errorHandler } = require("../../../Core/http-handler");

const handle = async (ctx, callback) => {
    try {
        ctx.body = { data: await callback() };
    } catch (error) {
        const exception = errorHandler(error);
        ctx.status = exception.status || 500;
        ctx.body = { code: exception.code, message: exception.message };
    }
};

const address = async (ctx) => handle(ctx, () => Module.getAddress(ctx.params));
const tokens = async (ctx) => handle(ctx, () => Module.getTokens(ctx.params, ctx.request.query));
const transactions = async (ctx) => handle(ctx, () => Module.getTransactions(ctx.params, ctx.request.query));
const transactionStatus = async (ctx) => handle(ctx, () => Module.getTransactionStatus(ctx.params));
const gasTracker = async (ctx) => handle(ctx, () => Module.getGasTracker());
const portfolioSummary = async (ctx) => handle(ctx, () => Module.getPortfolioSummary(ctx.params));

module.exports = {
    address,
    gasTracker,
    portfolioSummary,
    tokens,
    transactionStatus,
    transactions,
};
