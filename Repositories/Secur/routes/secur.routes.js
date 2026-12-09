const Controller = require("../controllers/secur.controller");
const config = require("../../../Core/config");
module.exports = server => {
    const path = config.basePath("/secur/organizations");
    server.get(path, Controller.discover);
    server.post(path, Controller.create);
    server.get(`${path}/:org`, Controller.detail);
    server.post(`${path}/:org/members`, Controller.saveMember);
    server.post(`${path}/:org/revoke`, Controller.revoke);
    server.get(`${path}/:org/vault`, Controller.entries);
    server.post(`${path}/:org/vault`, Controller.saveEntry);
    server.delete(`${path}/:org/vault/:entry`, Controller.deleteEntry);
    server.post(`${path}/:org/settings`, Controller.settings);
    server.post(`${path}/:org/check-in`, Controller.checkIn);
    server.post(`${path}/:org/recover`, Controller.recover);
    server.get(`${path}/:org/mailboxes`, Controller.mailboxes);
    server.post(`${path}/:org/mailboxes`, Controller.createMailbox);
    server.post(`${path}/:org/mailboxes/:mailbox/revoke`, Controller.revokeMailbox);
};
