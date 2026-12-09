const Module = require("../modules/secur.module");
const Auth = require("../modules/secur-authorization.module");
const handle = fn => async ctx => {
    ctx.set("Cache-Control", "no-store");
    try { Auth.owner(ctx.state.user); ctx.body = { data: await fn(ctx) }; }
    catch (error) {
        ctx.status = error.status || 500;
        ctx.body = { code: error.clientCode || "SECUR_UNAVAILABLE" };
    }
};
module.exports = {
    mailboxes: handle(ctx => require('../../ZMail/modules/zmail.module').list(ctx)),
    createMailbox: handle(ctx => require('../../ZMail/modules/zmail.module').create(ctx)),
    revokeMailbox: handle(ctx => require('../../ZMail/modules/zmail.module').revoke(ctx)),
    discover: handle(ctx => Module.discover(ctx.state.user)),
    create: handle(ctx => Module.create(ctx.request.body, ctx)),
    ...Object.fromEntries(["detail", "saveMember", "revoke", "entries", "saveEntry", "deleteEntry", "settings", "checkIn", "recover"].map(action => [action, handle(Module[action])])),
};
