const Face = require("../modules/vault-legacy-face.module");

const compare = async (ctx) => {
    ctx.set("Cache-Control", "no-store");
    try {
        ctx.body = await Face.compare({ body: ctx.request.body, legacyUser: ctx.state.legacyUser, ip: ctx.ip });
    } catch (error) {
        const code = error.code?.startsWith("FACE_COMPARE_") ? error.code : "FACE_COMPARE_UNAVAILABLE";
        ctx.status = error.status || 503;
        ctx.body = { error: code, code };
    }
};

module.exports = { compare };
