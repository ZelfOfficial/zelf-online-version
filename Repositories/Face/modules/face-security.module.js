const FacePow = require("./face-pow.module");
const FaceNonce = require("./face-nonce.module");
const FaceAttemptLimiter = require("./face-attempt-limiter.module");
const FaceReplay = require("./face-replay.module");
const { pickWhitelistedBody } = require("./face-body-whitelist.module");
const { ZELFPROOF_CLIENT_ERROR_STATUS } = require("../../ZelfProof/modules/zelf-proof.module");
const { normalizeZelfName } = require("../../Tags/modules/zelf-name.util");
const config = require("../../../Core/config");

const powEnforcement = () => String(config.faceSecurity?.pow?.enforcement || "log").toLowerCase();
const nonceEnforcement = () => String(config.faceSecurity?.nonce?.enforcement || "log").toLowerCase();

const identityFromAuthUser = (authUser) => {
    if (!authUser || typeof authUser !== "object") return null;
    const domain = authUser.domain || "zelf";
    if (authUser.tagName) {
        return `${String(authUser.tagName).toLowerCase()}@${String(domain).toLowerCase()}`;
    }
    if (authUser.ethAddress) {
        return `wallet:${String(authUser.ethAddress).toLowerCase()}`;
    }
    if (authUser.identifier) {
        return `auth:${String(authUser.identifier)}`;
    }
    if (authUser.session) {
        return `session:${String(authUser.session)}`;
    }
    return null;
};

const buildBodyIdentifier = (body, ctx) => {
    if (body?.zelfProof) {
        return `zelfProof:${String(body.zelfProof).slice(0, 64)}`;
    }
    const domain = body?.domain || ctx.state?.extractedDomain;
    const tagName = body?.tagName;
    if (tagName && domain) {
        return `${String(tagName).toLowerCase()}@${String(domain).toLowerCase()}`;
    }
    if (body?.identifier) return String(body.identifier);
    if (body?.zelfName) {
        return `${String(body.zelfName).toLowerCase()}@${String(domain || "zelf").toLowerCase()}`;
    }
    if (body?.id) return `record:${body.id}`;
    if (body?.owner) return `wallet:${String(body.owner).toLowerCase()}`;
    if (body?.email) return `email:${String(body.email).toLowerCase()}`;
    if (body?.staffEmail) return `staff:${String(body.staffEmail).toLowerCase()}`;
    if (body?.lawyerEmail) return `lawyer:${String(body.lawyerEmail).toLowerCase()}`;
    return null;
};

/**
 * Nonce / replay / PoW binding: authenticated session identity first so clients cannot
 * mismatch (e.g. zelf-keys with no tag in body). Body fields are fallback when JWT has no tag.
 */
const resolveFaceBindingIdentifier = (body, ctx) => {
    const fromAuth = identityFromAuthUser(ctx.state?.user);
    if (fromAuth) return fromAuth;
    return buildBodyIdentifier(body, ctx);
};

/** @deprecated use resolveFaceBindingIdentifier */
const buildIdentifier = resolveFaceBindingIdentifier;

/** Identity-scoped lockout key; null => device/session scope only (no shared fallback). */
const buildLockoutIdentityKey = (action, body, ctx) => {
    const identifier = resolveFaceBindingIdentifier(body, ctx);
    if (!identifier) return null;
    return `${action}:${identifier}`;
};

const countsTargetNameAttempts = (action) => {
    const name = String(action || "").toLowerCase();
    return name === "wallet-export" || name.endsWith("decrypt");
};

/**
 * Lockout key for the Zelf name being decrypted or exported.
 * Nonce and proof-of-work binding stay on the session identity.
 * @returns {string|null}
 */
const buildTargetLockoutKey = (action, body, ctx) => {
    if (!countsTargetNameAttempts(action)) return null;
    const domain = body?.domain || ctx?.state?.user?.domain || ctx?.state?.extractedDomain || "zelf";
    const raw = body?.zelfName || body?.tagName || body?.publicData?.zelfName || body?.publicData?.tagName;
    if (typeof raw !== "string" || !raw.trim()) return null;
    const normalized = normalizeZelfName(raw, domain);
    if (!normalized.zelfName) return null;
    return `target:${normalized.zelfName}`;
};

/**
 * Resolve binding + lockout keys for POST /api/face/nonce (ignores client `identifier` for binding).
 */
const resolveFaceNonceContext = (ctx) => {
    const action = ctx.request.body?.action;
    const body = ctx.request.body || {};
    const bindingIdentifier = resolveFaceBindingIdentifier(body, ctx);
    const sessionKey = sessionKeyFromUser(ctx.state?.user);
    const identityKey = bindingIdentifier ? `${action}:${bindingIdentifier}` : null;
    return { action, bindingIdentifier, sessionKey, identityKey };
};

const sessionKeyFromUser = (authUser) => {
    if (!authUser) return "anonymous";
    return String(authUser.session || authUser.identifier || authUser.ip || "anonymous");
};

const respondPowRequired = (ctx, challenge) => {
    ctx.status = 428;
    ctx.body = {
        message: "Proof of work required",
        code: "pow_required",
        pow: challenge,
    };
};

const respondClientError = (ctx, status, code, extra = {}) => {
    ctx.status = status;
    ctx.body = {
        message: code.replace(/_/g, " "),
        code,
        ...extra,
    };
};

const isFaceFailureResponse = (ctx) => {
    const status = ctx.status;
    if (!status || status < 400) return false;
    const code = ctx.body?.code;
    if (code === "ERR_VERIFICATION_FAILED" || code === "ERR_INVALID_PASSWORD") return true;
    if (status === 401 || status === 422) return true;
    if (code && Object.keys(ZELFPROOF_CLIENT_ERROR_STATUS).includes(code)) {
        return code !== "ERR_PASSWORD_REQUIRED";
    }
    const msg = String(ctx.body?.message || "").toUpperCase();
    return msg.includes("LIVENESS") || msg.includes("FACE") || msg.includes("VERIFICATION");
};

/**
 * Issue nonce (+ optional PoW) for POST /api/face/nonce
 */
const issueFaceNonce = async ({ action, identifier, sessionKey, failureCount = 0 }) => {
    const nonceResult = await FaceNonce.createNonce({ action, identifier, sessionKey });
    const payload = { ...nonceResult };

    const powAfter = config.faceSecurity?.attemptLimiter?.powAfterFailures || 2;
    if (failureCount >= powAfter) {
        payload.pow = await FacePow.issueChallenge({ action, identifier, failureCount });
    }

    return payload;
};

/**
 * Pre-handler checks: lockout, PoW, nonce, replay, body whitelist.
 */
const runFaceSecurityPre = async (ctx, action) => {
    const authUser = ctx.state.user || {};
    const rawBody = ctx.request.body || {};
    const { body, rejected } = pickWhitelistedBody(rawBody, action);

    if (rejected.length) {
        console.info("[face-security] stripped body keys", {
            action,
            rejected,
            path: ctx.path,
        });
    }

    ctx.request.body = body;

    const hasFace = body.faceBase64 != null && String(body.faceBase64).trim() !== "";
    if (!hasFace) {
        return true;
    }

    const identifier = resolveFaceBindingIdentifier(body, ctx);
    const identityKey = buildLockoutIdentityKey(action, body, ctx);
    const targetKey = buildTargetLockoutKey(action, body, ctx);
    const sessionKey = sessionKeyFromUser(authUser);
    const ip = ctx.request.ip;

    ctx.state.faceSecurity = {
        action,
        identifier,
        identityKey,
        targetKey,
        sessionKey,
        ip,
    };

    const { failureCount, powRequired } = await FaceAttemptLimiter.assertFaceAttemptAllowed({
        identityKey,
        targetKey,
        ip,
        deviceKey: sessionKey,
    });

    const powPayload = body.pow;
    if (powRequired) {
        if (!powPayload?.challengeId || powPayload.solution === undefined) {
            const challenge = await FacePow.issueChallenge({ action, identifier, failureCount });
            if (powEnforcement() === "require") {
                respondPowRequired(ctx, challenge);
                return false;
            }
            console.info("[face-security] pow missing (log mode)", { action, identifier, path: ctx.path });
        } else {
            const verified = await FacePow.verifySolution({
                challengeId: powPayload.challengeId,
                salt: powPayload.salt,
                difficulty: powPayload.difficulty,
                expiresAt: powPayload.expiresAt,
                signature: powPayload.signature,
                solution: powPayload.solution,
                identifier,
                action,
            });
            if (!verified.ok) {
                const challenge = await FacePow.issueChallenge({ action, identifier, failureCount });
                if (powEnforcement() === "require") {
                    if (verified.code === "face_pow_invalid") {
                        respondClientError(ctx, 409, "face_pow_invalid", { pow: challenge });
                    } else {
                        respondPowRequired(ctx, challenge);
                    }
                    return false;
                }
                console.info("[face-security] pow invalid (log mode)", { action, identifier, path: ctx.path });
            }
        }
    }

    const faceNonce = body.faceNonce;
    if (!faceNonce) {
        if (nonceEnforcement() === "require") {
            respondClientError(ctx, 409, "face_nonce_missing");
            return false;
        }
        console.info("[face-security] faceNonce missing (log mode)", { action, identifier, path: ctx.path });
    } else {
        const consumed = await FaceNonce.consumeNonce({
            nonce: faceNonce,
            action,
            identifier,
            sessionKey,
        });
        if (!consumed.ok) {
            if (nonceEnforcement() === "require") {
                respondClientError(ctx, 409, consumed.code || "face_nonce_invalid");
                return false;
            }
            console.info("[face-security] faceNonce not consumed (log mode)", {
                action,
                identifier,
                code: consumed.code,
            });
        }
    }

    if (body.faceBase64) {
        await FaceReplay.checkNotReplay({
            faceBase64: body.faceBase64,
            identifier,
            action,
            importId: body.importId,
        });
    }

    return true;
};

const runFaceSecurityPost = async (ctx) => {
    const meta = ctx.state.faceSecurity;
    if (!meta) return;

    const identityKey = meta.identityKey;
    const targetKey = meta.targetKey;
    try {
        if (isFaceFailureResponse(ctx)) {
            await FaceAttemptLimiter.recordFailedAttempt({
                identityKey,
                targetKey,
                ip: meta.ip,
                deviceKey: meta.sessionKey,
            });
            console.warn("[face-security] face attempt failed", {
                action: meta.action,
                identifier: meta.identifier,
                status: ctx.status,
                code: ctx.body?.code,
            });
        } else if (ctx.status && ctx.status < 400) {
            await FaceAttemptLimiter.recordSuccessfulAttempt({
                identityKey,
                targetKey,
                deviceKey: meta.sessionKey,
            });
            if (ctx.request.body?.faceBase64) {
                await FaceReplay.recordReplay({
                    faceBase64: ctx.request.body.faceBase64,
                    identifier: meta.identifier,
                    action: meta.action,
                    importId: ctx.request.body.importId,
                });
            }
        }
    } catch (err) {
        console.error("[face-security] post-hook error", err?.message || err);
    }
};

module.exports = {
    buildIdentifier,
    resolveFaceBindingIdentifier,
    buildLockoutIdentityKey,
    buildTargetLockoutKey,
    resolveFaceNonceContext,
    identityFromAuthUser,
    sessionKeyFromUser,
    issueFaceNonce,
    runFaceSecurityPre,
    runFaceSecurityPost,
    isFaceFailureResponse,
};
