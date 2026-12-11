/**
 * ZelfKey Module - Password Manager functionality similar to LastPass
 * Standalone version without external dependencies
 * @author Miguel Trevino <miguel@zelf.world>
 */
const TagsModule = require("../../Tags/modules/tags.module");
const TagsPartsModule = require("../../Tags/modules/tags-parts.module");
const ZelfKeyIPFSModule = require("./zelf-key-ipfs.module");
const ZelfProofModule = require("../../ZelfProof/modules/zelf-proof.module");
const WalrusModule = require("../../Walrus/modules/walrus.module");
const IPFS = require("../../../Core/ipfs");
const QRZelfProofExtractor = require("../../Tags/modules/qr-zelfproof-extractor.module");
const PGPKeyModule = require("../../PGP/modules/pgp-keys.module");
const {
    isWalrusStorageSupported,
    isIPFSStorageSupported,
} = require("../../Tags/config/supported-domains");
const { createNFT } = require("../../Avalanche/modules/avax-nft.module");
const { resolveEncryptVersion } = require("../../Tags/modules/tags-addresses.module");
const { ZELFPROOF_CLIENT_ERROR_STATUS } = require("../../ZelfProof/modules/zelf-proof.module");

const config = require("../../../Core/config");
const { normalizeZelfName } = require("../../Tags/modules/zelf-name.util");
const { errorHandler } = require("../../../Core/http-handler");
const { validate } = require("../../../Core/JoiUtils");
const {
    BULK_PASSWORDS_MAX,
    BULK_ZOTP_RETRIEVE_MAX,
    BULK_PASSWORD_RETRIEVE_MAX,
    PROTECTION_FACE,
    PROTECTION_FACE_PASSWORD,
    passwordCredentialSchema,
} = require("../middlewares/zelf-key.middleware");
const {
    resolveZotpTotpMetadataFields,
    resolveZotpTotpForRetrieve,
    normalizeSetupKey,
    createZotpValidationError,
} = require("./zelf-key-zotp.module");
const PlanLimits = require("./zelf-key-plan-limits.module");

const throwZelfIdentityRequired = () => {
    const error = new Error("401:ERR_ZELF_IDENTITY_REQUIRED");
    error.status = 401;
    error.clientCode = "ERR_ZELF_IDENTITY_REQUIRED";
    error.clientMessage = "Authenticated Zelf identity is required";
    throw error;
};

const throwSessionNotVerified = () => {
    const error = new Error("403:ERR_SESSION_NOT_VERIFIED");
    error.status = 403;
    error.clientCode = "ERR_SESSION_NOT_VERIFIED";
    error.clientMessage = "Session is not verified for this wallet";
    throw error;
};

const requestHasFace = (data) => typeof data?.faceBase64 === "string" && data.faceBase64.trim() !== "";

/** A hydrated session is verified only while `tagName` was copied from the stamp. A claim is not enough. */
const hasVerifiedStoreOwner = (authToken) => Boolean(firstNamed(authToken, ["verifiedTagName", "tagName"]));

const partsFromRawName = (raw, domainHint) => {
    const domain = domainHint || "zelf";
    const normalized = normalizeZelfName(String(raw).trim(), domain);

    if (!normalized.tagName) throwZelfIdentityRequired();

    return {
        identifier: normalized.tagName,
        domain: normalized.domain || domain,
        zelfName: normalized.zelfName,
    };
};

const firstNamed = (authToken, fields) =>
    fields
        .map((field) => authToken?.[field])
        .find((value) => typeof value === "string" && value.trim());

/**
 * Owner written on a Zelf Key (create, save, update).
 * Only the server-verified session identity: `verifiedTagName`, or `tagName` when hydrate /
 * markSessionIdentityVerified set it from that stamp. A client claim (`claimedTagName`, or
 * tagName / owner / keyOwner on the body) is never an owner. A device `identifier` is never an owner.
 */
const verifiedOwnerParts = (authToken) => {
    const raw = firstNamed(authToken, ["verifiedTagName", "tagName"]);

    if (!raw) throwZelfIdentityRequired();

    return partsFromRawName(raw, authToken?.domain || "zelf");
};

/**
 * Owner used to find records on read, list, and delete.
 * Prefers the verified identity. A session claim is accepted only so an existing face-checked
 * read or delete can still find that caller's records. It must not choose the owner written on a pin.
 */
const ownerParts = (authToken) => {
    const raw = firstNamed(authToken, ["verifiedTagName", "tagName", "claimedTagName"]);

    if (!raw) throwZelfIdentityRequired();

    return partsFromRawName(raw, authToken?.domain || "zelf");
};

const TYPES_REQUIRING_TRANSPORT_ENCRYPTION = new Set(["password", "notes", "note", "credit_card", "payment-card"]);
const SUPPORTED_CATEGORIES = ["password", "notes", "credit_card", "contact", "zotp"];

/**
 * keyOwner and category on a pin always name the verified owner, in lowercase `name.domain` form.
 * Fields the client put in the proof or the body do not override that.
 */
const withVerifiedKeyOwner = (publicData, owner) => {
    const fullTagName = TagsPartsModule.getFullTagName(owner.identifier, owner.domain);
    const type = typeof publicData?.type === "string" ? publicData.type : "";

    return {
        ...publicData,
        keyOwner: fullTagName,
        ...(SUPPORTED_CATEGORIES.includes(type) ? { category: `${fullTagName}_${type}` } : {}),
    };
};

const ZELF_KEY_CLIENT_ERROR_STATUS = {
    ...ZELFPROOF_CLIENT_ERROR_STATUS,
    ERR_MISSING_PASSWORD: 400,
};

const throwZelfKeyClientError = (code) => {
    const status = ZELF_KEY_CLIENT_ERROR_STATUS[code] || 500;
    throw new Error(`${status}:${code}`);
};

const isLivenessFailureMessage = (normalizedMessage) =>
    normalizedMessage.includes("liveness") ||
    normalizedMessage.includes("face is not central") ||
    normalizedMessage.includes("no face detected") ||
    normalizedMessage.includes("multiple face") ||
    normalizedMessage.includes("face not recognized");

const remapZelfKeyCaughtError = (error) => {
    if (typeof error?.code === "string" && error.code.startsWith("ERR_")) {
        const status =
            Number.isFinite(error.status) && error.status >= 400 && error.status < 600
                ? error.status
                : ZELF_KEY_CLIENT_ERROR_STATUS[error.code] || 422;

        throw new Error(`${status}:${error.code}`);
    }

    if (error?.message && typeof error.message === "string") {
        const normalizedMessage = error.message.toLowerCase();

        if (normalizedMessage.includes("password") && normalizedMessage.includes("invalid")) {
            throwZelfKeyClientError("ERR_INVALID_PASSWORD");
        }

        if (isLivenessFailureMessage(normalizedMessage)) {
            throwZelfKeyClientError("ERR_VERIFICATION_FAILED");
        }

        if (normalizedMessage.includes("password") && normalizedMessage.includes("required")) {
            throwZelfKeyClientError("ERR_PASSWORD_REQUIRED");
        }
    }

    throw error;
};

const identityPart = (value) => String(value ?? "").trim().toLowerCase();

/** Same rule as the extension: issuer + account, case-insensitive. Empty issuer is "unknown". */
const zotpAccountIdentity = (issuer, username) => `${identityPart(issuer) || "unknown"}\0${identityPart(username)}`;

const passwordLoginIdentity = (website, username) => `${identityPart(website)}\0${identityPart(username)}`;

const duplicateItemError = (code, message, details) => {
    const error = new Error(`409:${code}`);
    error.status = 409;
    error.clientCode = code;
    error.clientMessage = message;
    error.details = details;
    return error;
};

const isSameStoredRecord = (row, replacedId) => Boolean(replacedId) && (row?.id === replacedId || row?.cid === replacedId);

/**
 * Reject a second password with the same website and username, or a second 2FA
 * with the same issuer and account. An edit of that same record is allowed.
 * @param {"password"|"zotp"|string} type
 * @param {Object} data
 * @param {Object} authToken
 * @param {string|null} replacedId
 * @param {Set<string>} [seenInRequest]
 */
const assertUniqueVaultItem = async (type, data, authToken, replacedId, seenInRequest) => {
    if (type !== "password" && type !== "zotp") return;

    const key = type === "zotp" ? zotpAccountIdentity(data.issuer, data.username) : passwordLoginIdentity(data.website, data.username);
    const code = type === "zotp" ? "ERR_ZOTP_ALREADY_EXISTS" : "ERR_PASSWORD_ALREADY_EXISTS";
    const message =
        type === "zotp"
            ? "A 2FA account with this issuer and account already exists"
            : "A password for this website and username already exists";

    if (type === "password" && (!identityPart(data.website) || !identityPart(data.username))) return;
    if (type === "zotp" && !identityPart(data.username)) return;

    if (seenInRequest?.has(key)) {
        throw duplicateItemError(code, message, {});
    }

    const listed = await listData({ category: type }, authToken);
    const hit = (listed.data || []).find((row) => {
        const publicData = row.publicData || {};
        const rowKey = type === "zotp" ? zotpAccountIdentity(publicData.issuer, publicData.username) : passwordLoginIdentity(publicData.website, publicData.username);
        return rowKey === key;
    });

    if (hit && !isSameStoredRecord(hit, replacedId)) {
        throw duplicateItemError(code, message, { id: hit.id || hit.cid || null });
    }
};

const normalizeOptionalString = (value) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed || undefined;
};

/** True when a key-layer password is absent or only whitespace. Non-blank passwords are not trimmed. */
const isBlankKeyPassword = (value) => {
    if (typeof value !== "string") return !value;
    return value.trim() === "";
};

/**
 * Zelf ID password for ownership (decryptTag). Extension v4 often sends `masterPassword`;
 * site password on password-store rows stays in `password` and must not be used here.
 * @param {Object} data
 * @returns {string|undefined}
 */
const resolveZelfIdPasswordForOwnership = (data) => {
    if (!data || typeof data !== "object") return undefined;
    if (data.zelfIdPassword) return data.zelfIdPassword;

    const oldMasterPassword = normalizeOptionalString(data.oldMasterPassword);
    if (oldMasterPassword) return oldMasterPassword;

    const masterPassword = normalizeOptionalString(data.masterPassword);
    const password = normalizeOptionalString(data.password);

    if (data.type === "password") return masterPassword;

    return password ?? masterPassword;
};

const compactPublicData = (publicData) => {
    const next = {};

    for (const [key, value] of Object.entries(publicData || {})) {
        if (value === undefined || value === "") continue;
        next[key] = value;
    }

    return next;
};

const withFolderMetadata = (publicData, folder) =>
    compactPublicData({
        ...publicData,
        folder,
    });

/**
 * Resolve protection for a key. Legacy keys without `publicData.protection` default to
 * `face` because v4 ZelfKeys were encrypted without a proof password layer.
 * @param {string|undefined} value
 * @returns {"face"|"face_password"}
 */
const resolveProtection = (value) => {
    if (value === PROTECTION_FACE_PASSWORD) return PROTECTION_FACE_PASSWORD;
    return PROTECTION_FACE;
};

const protectionRequiresKeyPassword = (protection) => protection === PROTECTION_FACE_PASSWORD;

const protectionFromPreview = (preview) => {
    const storedProtection = preview?.publicData?.protection;

    if (storedProtection === PROTECTION_FACE_PASSWORD || storedProtection === PROTECTION_FACE) {
        return resolveProtection(storedProtection);
    }

    const layerRequiresPassword = ZelfProofModule.passwordLayerRequiresPassword(preview?.passwordLayer);

    if (layerRequiresPassword === true) return PROTECTION_FACE_PASSWORD;
    if (layerRequiresPassword === false) return PROTECTION_FACE;

    return null;
};

/**
 * Resolve retrieve protection from the stored proof. Request fields are only a fallback
 * when preview cannot read protection (e.g. upstream preview unavailable).
 * @param {Object} data retrieve request body
 * @returns {Promise<"face"|"face_password">}
 */
const resolveRetrieveProtection = async (data) => {
    const requestHint = data.publicData?.protection ?? data.protection;

    if (!data.zelfProof) {
        return resolveProtection(requestHint);
    }

    try {
        const version = resolveEncryptVersion({
            v: data.v,
            zelfEncryptVersion: data.zelfEncryptVersion,
            encryptVersion: data.encryptVersion,
            ...(data.publicData && typeof data.publicData === "object" ? data.publicData : {}),
        });

        const preview =
            version === 4
                ? await ZelfProofModule.preview({ zelfProof: data.zelfProof, stack: "v4" })
                : await ZelfProofModule.previewWithLegacyFallback({ zelfProof: data.zelfProof });

        const fromStored = protectionFromPreview(preview);

        if (fromStored) return fromStored;
    } catch (error) {
        console.warn("resolveRetrieveProtection preview failed; falling back to request hint", error?.message);
    }

    return resolveProtection(requestHint);
};

const assertProtectionStoreRules = (protection, keyPassword) => {
    if (protectionRequiresKeyPassword(protection) && !keyPassword) {
        throw new Error("400:ERR_MISSING_PASSWORD");
    }
};

/**
 * Client key-layer password on store (`masterPassword`) and retrieve (`password`) share the
 * same session/PGP unwrap path. Accept either field name.
 * @param {Object} data
 * @returns {string|undefined}
 */
const resolveKeyPasswordInput = (data) => data.masterPassword ?? data.password;

/**
 * Store payloads carry the secret being saved in `password` (password keys), so on store the
 * key-layer password is `masterPassword` ONLY. Falling back to `password` would treat the stored
 * site password as the Zelf ID password and break face-only IDs (VERIFICATION FAILED).
 */
const resolveStoreKeyPassword = (data) => data.masterPassword;

/**
 * Decrypt face + key-layer password consistently for store and retrieve.
 * @param {Object} data
 * @param {Object} authToken
 */
const decryptKeyCredentials = async (data, authToken, { store = false } = {}) =>
    TagsPartsModule.decryptParams(
        {
            password: store ? resolveStoreKeyPassword(data) : resolveKeyPasswordInput(data),
            faceBase64: data.faceBase64,
            removePGP: data.removePGP,
        },
        authToken,
    );

const stampV4PublicData = (publicData) =>
    compactPublicData({
        ...publicData,
        v: "4",
    });

const createMetadataAndPublicData = async (type, data, authToken) => {
    const { identifier, domain } = verifiedOwnerParts(authToken);

    const fullTagName = TagsPartsModule.getFullTagName(identifier, domain);
    const protection = resolveProtection(data.protection);

    const typePayload = {
        metadata: {},
        publicData: {},
        fullTagName,
        protection,
    };

    switch (type) {
        case "zotp": {
            const setupKeyResult = normalizeSetupKey(data.setupKey);
            if (!setupKeyResult.normalized) {
                throw createZotpValidationError(setupKeyResult.code, setupKeyResult.message);
            }

            const totpMeta = resolveZotpTotpMetadataFields(data);
            if (totpMeta.error) {
                throw createZotpValidationError(totpMeta.error.code, totpMeta.error.message);
            }

            typePayload.metadata = {
                setupKey: setupKeyResult.normalized,
                username: `${data.username}`,
                ...totpMeta.metadataFields,
            };

            typePayload.publicData = withFolderMetadata(
                {
                    category: `${fullTagName}_zotp`,
                    issuer: `${data.issuer}`,
                    keyOwner: fullTagName,
                    protection,
                    type,
                    username: `${data.username}`,
                },
                normalizeOptionalString(data.folder),
            );

            break;
        }
        case "password":
            typePayload.metadata = {
                password: `${data.password}`,
                username: `${data.username}`,
                // Notes are private: keep them inside the encrypted metadata (CSV "extra").
                ...(normalizeOptionalString(data.notes) ? { notes: `${data.notes}` } : {}),
            };

            typePayload.publicData = withFolderMetadata(
                {
                    alias: normalizeOptionalString(data.alias),
                    category: `${fullTagName}_password`,
                    keyOwner: fullTagName,
                    protection,
                    timestamp: `${new Date().toISOString()}`,
                    type,
                    username: data.username,
                    website: `${data.website}`,
                },
                normalizeOptionalString(data.folder),
            );

            break;
        case "notes":
            typePayload.metadata = data.keyValuePairs;

            typePayload.publicData = withFolderMetadata(
                {
                    category: `${fullTagName}_notes`,
                    keyOwner: fullTagName,
                    protection,
                    timestamp: `${new Date().toISOString()}`,
                    title: `${data.title}`,
                    type,
                },
                normalizeOptionalString(data.folder),
            );

            break;
        case "credit_card":
            typePayload.metadata = {
                cardNumber: `${data.cardNumber}`,
                cvv: `${data.cvv}`,
                expiryMonth: `${data.expiryMonth}`,
                expiryYear: `${data.expiryYear}`,
            };

            typePayload.publicData = withFolderMetadata(
                {
                    alias: normalizeOptionalString(data.alias),
                    card: JSON.stringify({
                        bankName: `${data.bankName}`,
                        expires: `${data.expiryMonth}/${data.expiryYear.slice(-2)}`,
                        name: `${data.cardName}`,
                        number: `****-****-****-${data.cardNumber.slice(-4)}`,
                    }),
                    category: `${fullTagName}_credit_card`,
                    keyOwner: fullTagName,
                    protection,
                    timestamp: `${new Date().toISOString()}`,
                    type,
                },
                normalizeOptionalString(data.folder),
            );

            break;
        default:
            throw new Error(`Unsupported data type: ${type}`);
    }

    typePayload.publicData = stampV4PublicData(withVerifiedKeyOwner(typePayload.publicData, { identifier, domain }));

    return typePayload;
};

const _store = async (publicData, metadata, faceBase64, identifier, authToken, type, keyPassword) => {
    const zelfKey = {
        zelfProof: null,
        zelfProofQRCode: null,
    };

    const protection = resolveProtection(publicData?.protection);
    assertProtectionStoreRules(protection, keyPassword);

    const dataToEncrypt = {
        _id: identifier,
        addServerPassword: false,
        faceBase64,
        metadata,
        publicData,
        password: protectionRequiresKeyPassword(protection) ? keyPassword : undefined,
        tolerance: "REGULAR",
        stack: "v4",
    };

    const { zelfProof } = await ZelfProofModule.encrypt(dataToEncrypt);
    zelfKey.zelfProof = zelfProof;
    zelfKey.zelfProofQRCode = await QRZelfProofExtractor.generateQRFromZelfProof(zelfProof);

    // Store ZOTP in Walrus
    if (isWalrusStorageSupported(authToken.domain, "zelfkeys")) {
        zelfKey.walrus = await WalrusModule.zelfKeyStorage(zelfKey.zelfProofQRCode, {
            zelfProof: zelfKey.zelfProof,
            publicData,
        });
    }

    // now save it in IPFS
    if (isIPFSStorageSupported(authToken.domain, "zelfkeys")) {
        zelfKey.ipfs = await ZelfKeyIPFSModule.saveZelfKey(
            {
                zelfProofQRCode: zelfKey.zelfProofQRCode,
                identifier,
                publicData: { ...publicData, walrus: zelfKey.walrus?.blobId },
            },
            authToken,
        );
    }

    // Pin QR code separately for NFT (using the same image)
    let qrCodeIPFS = null;

    try {
        qrCodeIPFS = await IPFS.pinFile(zelfKey.zelfProofQRCode, `${identifier}.png`, "image/png", {
            ...publicData,
            identifier,
        });
    } catch (ipfsError) {
        console.warn("⚠️ Failed to pin QR code to IPFS, continuing without IPFS:", ipfsError.message);
    }

    let NFT = null;

    try {
        NFT =
            config.avalanche.createNFT && qrCodeIPFS
                ? await createNFT(
                    {
                        identifier,
                        publicData,
                        url: qrCodeIPFS.url,
                        zelfProof: zelfKey.zelfProof,
                        zelfQR: zelfKey.zelfProofQRCode,
                    },
                    authToken,
                )
                : null;

        if (NFT) {
            const NFTJSON = JSON.stringify(NFT, null, 2);

            const base64Data = Buffer.from(NFTJSON).toString("base64");
            const base64Json = `data:application/json;base64,${base64Data}`;

            await IPFS.pinFile(base64Json, `${identifier}_nft_transaction.json`, "application/json", {
                category: `${publicData.category}_nft_transaction`,
                explorerUrl: NFT.explorerUrl,
                identifier,
                metadata: JSON.stringify(NFT.metadata),
                transactionHash: NFT.transactionHash,
                receipt: JSON.stringify({
                    contractAddress: NFT.contractAddress,
                    cost: NFT.cost,
                    metadataUrl: NFT.metadataUrl,
                    owner: NFT.owner,
                    tokenId: NFT.tokenId,
                }),
            });
        }
    } catch (ipfsError) {
        console.warn("⚠️ Failed to pin NFT transaction to IPFS, continuing without IPFS:", ipfsError.message);
    }

    return {
        ...zelfKey,
        NFT,
    };
};

/**
 * Store website passwords
 * @param {Object} data
 * @param {string} data.website - Website URL or name
 * @param {string} data.username - Username/email for the site
 * @param {string} data.password - Password for the site
 * @param {string} data.notes - Additional notes
 * @param {string} data.faceBase64 - User's face for encryption
 * @param {string} data.password - User's master password
 * @returns {Promise<Object>}
 */
// Helper function to generate short timestamp (e.g., H2M0)
const getShortTimestamp = () => {
    const now = new Date();
    const hours = now.getHours();
    const minutes = now.getMinutes();

    return `H${hours}M${minutes}`;
};

/**
 * Main function to handle different types of data storage
 * @param {Object} data
 * @param {string} data.type - Type of data to store (password, notes, credit_card)
 * @param {Object} data.payload - Data payload specific to the type
 * @param {string} data.faceBase64 - User's face for encryption
 * @param {string} data.password - User's master password
 * @returns {Promise<Object>}
 */
const storeData = async (data, authToken) => {
    try {
        const proved = await ensureStoreOwner(data, authToken);

        const { type, domain } = data;

        const protectionHint = resolveProtection(data.protection);
        assertProtectionStoreRules(protectionHint, normalizeOptionalString(resolveStoreKeyPassword(data)));

        const decryptedParams = await decryptKeyCredentials(data, authToken, { store: true });

        let decryptedSensitiveData = {};

        switch (type) {
            case "credit_card":
                decryptedSensitiveData = await TagsPartsModule.decryptCreditCardParams(data, authToken);

                if (!_isValidCreditCard(decryptedSensitiveData.cardNumber)) {
                    throw new Error("409:invalid_credit_card_number");
                }

                break;
            case "password":
                decryptedSensitiveData = await TagsPartsModule.decryptPasswordParams(data, authToken);

                break;
            case "notes":
                decryptedSensitiveData = await TagsPartsModule.decryptNotesParams(data, authToken);

                break;
            default:
                break;
        }

        const faceBase64 = decryptedParams.face;

        const ownership =
            proved ||
            (await _validateOwnership(data.faceBase64, resolveZelfIdPasswordForOwnership(data), authToken, {
                ...data,
                verifiedOwnerOnly: true,
            }));

        let capacityDecision = null;
        if (type === "password" || type === "zotp") {
            try {
                capacityDecision = await assertVaultCapacity(type, data, authToken, ownership?.publicData);
            } catch (error) {
                if (allowPasswordOverflow(type, data) && isPlanLimitReached(error)) {
                    capacityDecision = { allowed: true, isUpdate: false, replacedId: null, planOverflow: true };
                } else {
                    throw error;
                }
            }
        }

        await assertUniqueVaultItem(type, data, authToken, capacityDecision?.replacedId || null);

        const { metadata, publicData, fullTagName, protection } = await createMetadataAndPublicData(
            type,
            { ...data, faceBase64, ...decryptedSensitiveData },
            authToken,
        );

        assertProtectionStoreRules(protection, decryptedParams.password);

        const shortTimestamp = getShortTimestamp();

        const identifier = `${fullTagName}_${shortTimestamp}`;

        const result = await _store(
            publicData,
            metadata,
            faceBase64,
            identifier,
            authToken,
            type,
            decryptedParams.password,
        );

        await retireReplacedRecord(capacityDecision?.replacedId, result);

        return {
            ...result,
            type,
            replacedId: capacityDecision?.replacedId || null,
            message: "Data stored successfully",
        };
    } catch (error) {
        console.error("Error in storeData:", error);

        try {
            remapZelfKeyCaughtError(error);
        } catch (mapped) {
            throw mapped;
        }

        throw error;
    }
};

const formatStoreError = (error) => {
    const handled = errorHandler(error);

    return {
        message: handled.message,
        code: handled.code,
        ...(error?.details && typeof error.details === "object" ? error.details : {}),
    };
};

const assertVaultCapacity = async (kind, item, authToken, tagPublicData) => {
    const listed = await listData({ category: kind }, authToken);
    return PlanLimits.assertCanAdd({
        authUser: authToken,
        kind,
        used: listed.totalCount || 0,
        items: listed.data || [],
        item,
        tagPublicData,
    });
};

const retireReplacedRecord = async (replacedId, stored) => {
    if (!replacedId) return;
    const newId = stored?.ipfs?.id;
    if (!newId || newId === replacedId) return;

    try {
        await IPFS.deleteFiles([replacedId]);
    } catch (error) {
        try {
            await IPFS.deleteFiles([newId]);
        } catch (rollbackError) {
            console.error("ZelfKey replace rollback failed", rollbackError);
        }
        console.error("ZelfKey replace failed", error);
        throw new Error("409:failed_to_replace_zelf_key");
    }
};

const isPlanLimitReached = (error) => error?.clientCode === "ERR_PLAN_LIMIT_REACHED";

/**
 * A migration/import may store every password. Manual saves still stop at the cap.
 * Opening a row past the cap is refused later (`planLocked` / ERR_PLAN_ITEM_LOCKED).
 */
const allowPasswordOverflow = (kind, data) => kind === "password" && data?.allowPlanOverflow === true;

const openPasswordCapacity = async (authToken, tagPublicData, { allowPlanOverflow = false } = {}) => {
    const listed = await listData({ category: "password" }, authToken);
    const items = listed.data || [];
    let used = listed.totalCount || items.length;
    const entitlement = await PlanLimits.resolveEntitlement(authToken, {
        tagPublicData: tagPublicData ?? null,
        skipTagLookup: true,
        allowIdentifierOwner: true,
    });

    if (!entitlement) {
        return {
            take() {
                return { allowed: true, isUpdate: false, replacedId: null };
            },
            commit() {},
        };
    }

    const account = await PlanLimits.loadAccount(entitlement.identity.zelfName);
    const replacedIds = new Set();

    return {
        take(item) {
            const target = PlanLimits.findEditTarget("password", item, items);
            const replacedId = target ? target.id || target.cid : null;
            const isUpdate = Boolean(replacedId) && !replacedIds.has(replacedId);
            const decision = PlanLimits.evaluateLimit({
                plan: entitlement.plan,
                kind: "password",
                used,
                slots: account.slots,
                isUpdate,
                domainConfig: entitlement.domainConfig,
            });
            if (!decision.allowed) {
                if (allowPlanOverflow && !isUpdate) {
                    return { ...decision, allowed: true, planOverflow: true, isUpdate: false, replacedId: null };
                }
                throw PlanLimits.limitReachedError(decision);
            }
            return { ...decision, isUpdate, replacedId: isUpdate ? replacedId : null };
        },
        commit(decision) {
            if (decision.isUpdate && decision.replacedId) replacedIds.add(decision.replacedId);
            else if (!decision.isUpdate) used += 1;
        },
    };
};

const _storePasswordRecord = async (itemData, authToken, sharedContext, identifierSuffix = "") => {
    const { faceBase64, face, removePGP, keyPassword, defaultProtection } = sharedContext;

    const decryptedSensitiveData = await TagsPartsModule.decryptPasswordParams(
        { ...itemData, removePGP },
        authToken,
    );

    const { metadata, publicData, fullTagName, protection } = await createMetadataAndPublicData(
        "password",
        {
            ...itemData,
            faceBase64,
            face,
            protection: itemData.protection ?? defaultProtection,
            ...decryptedSensitiveData,
        },
        authToken,
    );

    assertProtectionStoreRules(protection, keyPassword);

    const shortTimestamp = getShortTimestamp();
    const identifier = `${fullTagName}_${shortTimestamp}${identifierSuffix ? `_${identifierSuffix}` : ""}`;

    const result = await _store(publicData, metadata, face, identifier, authToken, "password", keyPassword);

    return {
        ...result,
        type: "password",
        message: "Data stored successfully",
    };
};

/**
 * Bulk import website passwords with a single face + masterPassword verification.
 * @param {Object} data
 * @param {string} data.faceBase64
 * @param {string} [data.masterPassword]
 * @param {boolean} [data.removePGP]
 * @param {Array<Object>} data.passwords - Per-credential fields (website, username, password, etc.)
 * @param {Object} authToken
 * @returns {Promise<Object>}
 */
const storePasswordsBulk = async (data, authToken) => {
    const proved = await ensureStoreOwner(data, authToken);

    const { faceBase64, removePGP, passwords } = data;

    const batchProtectionHint = resolveProtection(data.protection);
    assertProtectionStoreRules(batchProtectionHint, normalizeOptionalString(resolveStoreKeyPassword(data)));

    const decryptedParams = await decryptKeyCredentials({ faceBase64, removePGP, ...data }, authToken);

    const ownership =
        proved ||
        (await _validateOwnership(faceBase64, resolveZelfIdPasswordForOwnership(data), authToken, {
            ...data,
            verifiedOwnerOnly: true,
        }));
    const capacity = await openPasswordCapacity(authToken, ownership?.publicData, {
        allowPlanOverflow: allowPasswordOverflow("password", data),
    });

    const batchProtection = resolveProtection(data.protection);
    assertProtectionStoreRules(batchProtection, decryptedParams.password);

    const sharedContext = {
        faceBase64,
        face: decryptedParams.face,
        removePGP,
        keyPassword: decryptedParams.password,
        defaultProtection: data.protection,
    };

    const success = [];
    const failed = [];
    const seenLogins = new Set();
    // Two batches sent in the same minute would otherwise reuse `${tag}_H{h}M{m}_${index}`.
    const batchTag = Date.now().toString(36);

    for (let index = 0; index < passwords.length; index++) {
        const item = passwords[index];
        const valid = validate(passwordCredentialSchema, item);

        if (valid.error) {
            failed.push({
                index,
                message: valid.error.message.trim(),
                code: "ValidationError",
            });
            continue;
        }

        try {
            const decision = capacity.take(item);
            await assertUniqueVaultItem("password", item, authToken, decision.replacedId || null, seenLogins);
            const stored = await _storePasswordRecord(item, authToken, sharedContext, `${batchTag}_${index}`);
            await retireReplacedRecord(decision.replacedId, stored);
            capacity.commit(decision);
            seenLogins.add(passwordLoginIdentity(item.website, item.username));
            success.push({
                index,
                ...stored,
                replacedId: decision.replacedId || null,
            });
        } catch (error) {
            failed.push({
                index,
                ...formatStoreError(error),
            });
        }
    }

    return {
        success,
        failed,
        total: passwords.length,
        successCount: success.length,
        failedCount: failed.length,
        maxBatchSize: BULK_PASSWORDS_MAX,
    };
};

/**
 * Retrieve stored data using ZelfProof
 * @param {Object} data
 * @param {string} data.zelfProof - Encrypted ZelfProof
 * @param {string} data.faceBase64 - User's face for decryption
 * @param {string} [data.password] - Optional ZelfProof password
 * @param {string} data.clientPublicKey - Client ephemeral public key for transport encryption
 * @param {string} [data.type] - Record type (password, notes, credit_card, ...)
 * @returns {Promise<Object>}
 */
const assertPasswordRowOpen = async (id, authToken) => {
    const listed = await listData({ category: "password", annotatePlanLocks: true }, authToken);
    const row = (listed.data || []).find((item) => item.id === id || item.cid === id);

    if (row?.planLocked) {
        throw PlanLimits.itemLockedError(
            row.planLock || {
                kind: "password",
                count: listed.totalCount || 0,
                limit: null,
                plan: "free",
                tokenCost: 0,
                extraSlots: 0,
            },
        );
    }
};

const retrieveData = async (data, authToken) => {
    const { zelfProof, type, clientPublicKey } = data;

    let decryptedParams = null;
    let pgp = null;
    let zelfKey = null;

    const protection = await resolveRetrieveProtection(data);

    if (protectionRequiresKeyPassword(protection) && isBlankKeyPassword(resolveKeyPasswordInput(data))) {
        throw new Error("400:ERR_MISSING_PASSWORD");
    }

    decryptedParams = await decryptKeyCredentials(data, authToken);

    if (isBlankKeyPassword(decryptedParams?.password)) {
        decryptedParams.password = undefined;
    }

    if (protectionRequiresKeyPassword(protection)) {
        if (!decryptedParams.password) {
            throw new Error("400:ERR_MISSING_PASSWORD");
        }
    } else {
        decryptedParams.password = undefined;
    }

    if (data.id && (!type || type === "password")) {
        await assertPasswordRowOpen(data.id, authToken);
    }

    try {
        const version = resolveEncryptVersion({
            v: data.v,
            zelfEncryptVersion: data.zelfEncryptVersion,
            encryptVersion: data.encryptVersion,
            ...(data.publicData && typeof data.publicData === "object" ? data.publicData : {}),
        });

        zelfKey = await ZelfProofModule.decrypt({
            faceBase64: decryptedParams.face,
            os: "DESKTOP",
            password: decryptedParams.password,
            zelfProof,
            ...(version === 4 ? { stack: "v4" } : {}),
        });
    } catch (error) {
        console.error({ error });

        try {
            remapZelfKeyCaughtError(error);
        } catch (mapped) {
            throw mapped;
        }

        throw new Error("409:failed_to_decrypt");
    }

    if (!zelfKey) throw new Error("409:zelf_key_record_not_found");

    const resolvedType = type || zelfKey?.publicData?.type;

    if (TYPES_REQUIRING_TRANSPORT_ENCRYPTION.has(resolvedType) && zelfKey.metadata) {
        if (!clientPublicKey) throw new Error("409:missing_client_public_key");

        try {
            pgp = await PGPKeyModule.encryptToPublicKey(zelfKey.metadata, clientPublicKey);
            zelfKey.metadata = {};
        } catch (error) {
            console.error("failed_to_encrypt_metadata_for_transport", error);
            throw new Error("409:failed_to_encrypt_metadata_for_transport");
        }
    }

    const totpForRetrieve = resolveZotpTotpForRetrieve(zelfKey?.publicData, zelfKey?.metadata);
    if (totpForRetrieve && zelfKey?.publicData) {
        zelfKey.publicData = {
            ...zelfKey.publicData,
            ...totpForRetrieve,
        };
    }

    return {
        ...zelfKey,
        pgp,
    };
};

/** zOTP records opened in parallel by retrieveZOTPsBulk; each one decrypts against the ZelfProof service. */
const BULK_ZOTP_RETRIEVE_CONCURRENCY = 3;

/**
 * Open several zOTP records with one face capture ("Show codes" in the apps, zelf-extension#133).
 * The face replay guard accepts a capture once per action, so the apps can't reuse it across
 * per-record /retrieve calls. Each record goes through retrieveData (its stored protection decides
 * if the password is used); records that aren't zOTP are refused, so passwords, notes and cards
 * keep their transport encryption.
 * When none opens, the first record's error is thrown so the face lockout counts the attempt.
 * @param {Object} data
 * @param {string} data.faceBase64
 * @param {string} [data.password] - Zelf ID credential, only for face_password records
 * @param {Array<{zelfProof: string, v?: string}>} data.items
 * @param {Object} authToken
 * @returns {Promise<Object>}
 */
const retrieveZOTPsBulk = async (data, authToken) => {
    const { faceBase64, password, masterPassword, removePGP, items } = data;

    const results = new Array(items.length);
    let next = 0;

    const openItem = async (index) => {
        const item = items[index];
        try {
            const zelfKey = await retrieveData(
                { zelfProof: item.zelfProof, v: item.v, faceBase64, password, masterPassword, removePGP },
                authToken
            );
            if (zelfKey?.publicData?.type !== "zotp") throw new Error("409:not_a_zotp");
            results[index] = { ok: true, value: { index, ...zelfKey } };
        } catch (error) {
            results[index] = { ok: false, error };
        }
    };

    const worker = async () => {
        while (next < items.length) {
            await openItem(next++);
        }
    };

    await Promise.all(Array.from({ length: Math.min(BULK_ZOTP_RETRIEVE_CONCURRENCY, items.length) }, worker));

    const success = [];
    const failed = [];
    results.forEach((result, index) => {
        if (result.ok) success.push(result.value);
        else failed.push({ index, ...formatStoreError(result.error) });
    });

    if (!success.length) throw results[0].error;

    return {
        success,
        failed,
        total: items.length,
        successCount: success.length,
        failedCount: failed.length,
        maxBatchSize: BULK_ZOTP_RETRIEVE_MAX,
    };
};

/** Passwords opened in parallel by retrievePasswordsBulk; each one decrypts against the ZelfProof service. */
const BULK_PASSWORD_RETRIEVE_CONCURRENCY = 3;

/**
 * Plan locks of the rows a bulk request names by id, read with one list call.
 * @returns {Promise<Map<string, Object>>} row id or cid -> planLock, only for locked rows
 */
const lockedPasswordRows = async (items, authToken) => {
    const locked = new Map();
    if (!items.some((item) => item.id)) return locked;

    const listed = await listData({ category: "password", annotatePlanLocks: true }, authToken);
    for (const row of listed.data || []) {
        if (!row?.planLocked) continue;
        const planLock = row.planLock || { kind: "password", count: listed.totalCount || 0, limit: null, plan: "free", tokenCost: 0, extraSlots: 0 };
        if (row.id) locked.set(row.id, planLock);
        if (row.cid) locked.set(row.cid, planLock);
    }
    return locked;
};

/**
 * Open several passwords with one face capture (password export in the extension).
 * The face replay guard accepts a capture once per action, so the export can't reuse it across
 * per-record /retrieve calls. Each record goes through retrieveData with the client's public key,
 * so every password still travels encrypted to that key, and its stored protection decides if the
 * password is used. Records that aren't passwords are refused, so notes, cards and zOTP can't be
 * opened through this route. Rows sent with their `id` get the same plan lock check as /retrieve.
 * When none opens, the first record's error is thrown so the face lockout counts the attempt.
 * @param {Object} data
 * @param {string} data.faceBase64
 * @param {string} [data.password] - Zelf ID credential, only for face_password records
 * @param {string} [data.masterPassword]
 * @param {string} data.clientPublicKey - Client ephemeral public key for transport encryption
 * @param {Array<{zelfProof: string, v?: string, id?: string}>} data.items
 * @param {Object} authToken
 * @returns {Promise<Object>}
 */
const retrievePasswordsBulk = async (data, authToken) => {
    const { faceBase64, password, masterPassword, removePGP, clientPublicKey, items } = data;

    if (!clientPublicKey) throw new Error("409:missing_client_public_key");

    const locked = await lockedPasswordRows(items, authToken);
    const results = new Array(items.length);
    let next = 0;

    const openItem = async (index) => {
        const item = items[index];
        try {
            if (item.id && locked.has(item.id)) throw PlanLimits.itemLockedError(locked.get(item.id));

            const zelfKey = await retrieveData(
                {
                    zelfProof: item.zelfProof,
                    v: item.v,
                    faceBase64,
                    password,
                    masterPassword,
                    removePGP,
                    clientPublicKey,
                    type: "password",
                },
                authToken
            );
            if (zelfKey?.publicData?.type !== "password") throw new Error("409:not_a_password");
            if (!zelfKey.pgp?.encryptedMessage) throw new Error("409:failed_to_encrypt_metadata_for_transport");
            results[index] = { ok: true, value: { index, ...zelfKey } };
        } catch (error) {
            results[index] = { ok: false, error };
        }
    };

    const worker = async () => {
        while (next < items.length) {
            await openItem(next++);
        }
    };

    await Promise.all(Array.from({ length: Math.min(BULK_PASSWORD_RETRIEVE_CONCURRENCY, items.length) }, worker));

    const success = [];
    const failed = [];
    results.forEach((result, index) => {
        if (result.ok) success.push(result.value);
        else failed.push({ index, ...formatStoreError(result.error) });
    });

    if (!success.length) throw results[0].error;

    return {
        success,
        failed,
        total: items.length,
        successCount: success.length,
        failedCount: failed.length,
        maxBatchSize: BULK_PASSWORD_RETRIEVE_MAX,
    };
};

/**
 * Preview stored data without full decryption
 * @param {Object} data
 * @param {string} data.zelfProof - Encrypted ZelfProof
 * @param {string} data.faceBase64 - User's face for preview
 * @returns {Promise<Object>}
 */
const previewData = async (data, authToken) => {
    try {
        const { zelfProof, faceBase64 } = data;

        return {
            success: true,
            publicData: null,
            message: "Data preview successful",
        };
    } catch (error) {
        console.error("Error previewing data:", error);
        throw new Error("Failed to preview data");
    }
};

/**
 * Create NFT-ready data structure from ZelfKey storage
 * This function prepares the data for NFT minting with proper metadata
 * @param {Object} data
 * @param {string} data.zelfProof - Encrypted ZelfProof string
 * @param {string} data.faceBase64 - User's face for verification
 * @param {string} data.password - User's master password
 * @returns {Promise<Object>} NFT-ready data structure
 */
const createNFTReadyData = async (data, authToken) => {
    try {
        const { zelfProof, faceBase64, password } = data;

        const retrievedData = await retrieveData(
            {
                zelfProof,
                faceBase64,
                password,
            },
            authToken,
        );

        if (!retrievedData.success || !retrievedData.data.ipfs) {
            throw new Error("No IPFS data available for NFT creation");
        }

        const { ipfs, publicData } = retrievedData.data;

        // Create NFT-ready structure
        const nftReadyData = {
            success: true,
            zelfKeyData: {
                publicData,
                ipfs: {
                    hash: ipfs.hash,
                    gatewayUrl: ipfs.gatewayUrl,
                    pinSize: ipfs.pinSize,
                    timestamp: ipfs.timestamp,
                    name: ipfs.name,
                    metadata: ipfs.metadata,
                },
                message: `NFT-ready data created from ${publicData.type}`,
                timestamp: new Date().toISOString(),
            },
            nftMetadata: {
                name: `ZelfKey ${publicData.type.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase())}`,
                description: `Secure ${publicData.type.replace(/_/g, " ")} stored with ZelfKey biometric encryption`,
                image: ipfs.gatewayUrl,
                external_url: "https://zelf.world",
                attributes: [
                    {
                        trait_type: "Data Type",
                        value: publicData.type.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase()),
                    },
                    {
                        trait_type: "Storage Method",
                        value: "ZelfKey Biometric Encryption",
                    },
                    {
                        trait_type: "Security Level",
                        value: "Maximum",
                    },
                    {
                        trait_type: "IPFS Hash",
                        value: ipfs.hash,
                    },
                    {
                        trait_type: "Timestamp",
                        value: ipfs.timestamp,
                    },
                    {
                        trait_type: "Project",
                        value: "ZelfKey Avalanche Integration",
                    },
                ],
                properties: {
                    files: [
                        {
                            type: "image/png",
                            uri: ipfs.gatewayUrl,
                        },
                    ],
                    category: "image",
                    zelfKey: {
                        type: publicData.type,
                        encrypted: true,
                        biometric: true,
                        ipfs: {
                            hash: ipfs.hash,
                            gateway: ipfs.gatewayUrl,
                        },
                    },
                },
            },
            message: "NFT-ready data structure created successfully",
        };

        return nftReadyData;
    } catch (error) {
        console.error("Error creating NFT-ready data:", error);
        throw new Error(`Failed to create NFT-ready data: ${error.message}`);
    }
};

const canonicalZelfKeyOwnerRef = (value, domain = "zelf") => {
    if (!value) return "";

    const suffix = `.${domain}`;
    const bare = value.endsWith(suffix) ? value.slice(0, -suffix.length) : value;

    return TagsPartsModule.getFullTagName(bare, domain);
};

const _ownsZelfKey = (publicData, fullTagName, domain = "zelf") => {
    const keyOwner = publicData?.keyOwner || "";
    const category = publicData?.category || "";

    const ownerCanon = canonicalZelfKeyOwnerRef(keyOwner, domain);
    const userCanon = canonicalZelfKeyOwnerRef(fullTagName, domain);

    if (ownerCanon === userCanon) return true;
    if (keyOwner === fullTagName) return true;

    return SUPPORTED_CATEGORIES.some(
        (name) =>
            category === `${userCanon}_${name}` ||
            category === `${fullTagName}_${name}` ||
            (ownerCanon === userCanon && category === `${keyOwner}_${name}`),
    );
};

const _listCategoryPrefixesForOwner = (identifier, domain) => {
    const canonical = TagsPartsModule.getFullTagName(identifier, domain);
    const legacyConcat = `${identifier}${domain ? `.${domain}` : ""}`;
    const legacyDoubleDomain = `${canonical}.${domain}`;

    return [...new Set([canonical, legacyConcat, legacyDoubleDomain])];
};

/**
 * List data by category
 * @param {Object} data - Query parameters
 * @param {Object} authToken - Authentication token
 * @returns {Promise<Object>} List of data items in the specified category
 */
const listData = async (data, authToken) => {
    try {
        const { category, tagName: queryTagName } = data;
        const owned = ownerParts(authToken);
        let identifier = owned.identifier;
        let domain = owned.domain;

        // Allow tagName override only for staff or when it matches the authenticated user
        if (queryTagName && queryTagName.trim()) {
            const isStaff = authToken.accountType === "staff";
            const requested = normalizeZelfName(queryTagName, domain);
            const userTagName = identifier ? `${identifier}.${domain}` : "";
            if (isStaff || requested.zelfName === userTagName) {
                identifier = requested.tagName;
                domain = requested.domain;
            }
        }
        const fullTagName = TagsPartsModule.getFullTagName(identifier, domain);

        const results = [];
        const seenIds = new Set();
        const searchCategories = [];

        for (const prefix of _listCategoryPrefixesForOwner(identifier, domain)) {
            const searchCategory = `${prefix}_${category}`;
            searchCategories.push(searchCategory);

            const ipfsResults = await IPFS.filter("category", searchCategory);

            if (!Array.isArray(ipfsResults)) continue;

            for (const item of ipfsResults) {
                const publicData = item.publicData || {};

                if (!_ownsZelfKey(publicData, fullTagName, domain)) continue;

                const rowId = item.id || item.cid;
                if (!rowId || seenIds.has(rowId)) continue;
                seenIds.add(rowId);

                results.push({
                    id: rowId,
                    cid: item.cid,
                    url: item.url,
                    publicData,
                    createdAt: item.created_at || item.createdAt,
                    updatedAt: item.updated_at || item.updatedAt,
                });
            }
        }

        const visible = data.annotatePlanLocks && category === "password"
            ? await PlanLimits.withPasswordViewLocks(results, authToken)
            : results;

        return {
            success: true,
            message: `Found ${visible.length} items in category: ${category}`,
            category,
            data: visible,
            timestamp: new Date().toISOString(),
            fullTagName,
            searchCategory: searchCategories[0],
            searchCategories,
            totalCount: results.length,
        };
    } catch (error) {
        if (error?.status === 401 || error?.status === 403) throw error;
        console.error("Error listing data:", error);
        throw new Error(`Failed to list data: ${error.message}`);
    }
};

/**
 * List data for dashboard - requires identifier (user.domain), enforces staff/ownership
 * @param {string} identifier - Full tag name (e.g. miguel.zelf)
 * @param {string} [category] - Optional category filter
 * @param {Object} authToken - Authentication token
 * @returns {Promise<Object>} List of data items
 */
const listDataForDashboard = async (identifier, category, authToken) => {
    const parts = identifier.split(".");
    if (parts.length < 2) {
        throw new Error("400:Invalid identifier format. Use user.domain (e.g. miguel.zelf)");
    }
    const domainPart = parts.pop();
    const identifierPart = parts.join(".");

    const accountType = authToken?.accountType || authToken?.publicData?.accountType || "";
    const isPrivileged = ["staff", "staff_account", "lawyer", "lawyer_account"].includes(accountType);
    const userIdentifier = authToken?.verifiedTagName || authToken?.tagName || authToken?.claimedTagName;
    const requestedOwner = normalizeZelfName(identifier, domainPart);
    if (!isPrivileged) {
        const userTagName = userIdentifier ? normalizeZelfName(userIdentifier, authToken?.domain || domainPart).zelfName : "";
        if (!userTagName || requestedOwner.zelfName !== userTagName) {
            throw new Error("403:Not authorized to query ZelfKeys for this identifier");
        }
    }

    const syntheticAuthToken = {
        ...authToken,
        tagName: requestedOwner.tagName,
        identifier: requestedOwner.tagName,
        domain: requestedOwner.domain,
    };

    if (category) {
        return listData({ category }, syntheticAuthToken);
    }
    return listAllData({}, syntheticAuthToken);
};

/**
 * List all data for dashboard across all categories
 * @param {string} identifier - Full tag name (e.g. miguel.zelf)
 * @param {Object} authToken - Authentication token
 * @returns {Promise<Object>} Merged list of all data items by category
 */
const listAllDataForDashboard = async (identifier, authToken) => {
    const resultsByCategory = {};
    let totalCount = 0;

    for (const cat of SUPPORTED_CATEGORIES) {
        const listResult = await listDataForDashboard(identifier, cat, authToken);
        resultsByCategory[cat] = listResult.data || [];
        totalCount += (listResult.data || []).length;
    }

    return {
        success: true,
        message: `Found ${totalCount} items across all categories`,
        data: resultsByCategory,
        timestamp: new Date().toISOString(),
        totalCount,
    };
};

/**
 * List all data across all categories
 * @param {Object} data - Query parameters (optional tagName)
 * @param {Object} authToken - Authentication token
 * @returns {Promise<Object>} Merged list of all data items by category
 */
const listAllData = async (data, authToken) => {
    const resultsByCategory = {};
    let totalCount = 0;

    for (const category of SUPPORTED_CATEGORIES) {
        const listResult = await listData({ ...data, category }, authToken);
        resultsByCategory[category] = listResult.data || [];
        totalCount += (listResult.data || []).length;
    }

    return {
        success: true,
        message: `Found ${totalCount} items across all categories`,
        data: resultsByCategory,
        timestamp: new Date().toISOString(),
        totalCount,
    };
};

const _assertKeyRecordBelongsToCaller = async (id, authToken) => {
    const { identifier, domain } = ownerParts(authToken);
    const fullTagName = TagsPartsModule.getFullTagName(identifier, domain);

    let item;

    try {
        item = await IPFS.getFileById(id);
    } catch (error) {
        throw new Error("404:ZelfKey not found");
    }

    const publicData = item.publicData || {};

    if (!_ownsZelfKey(publicData, fullTagName, domain)) {
        throw new Error("403:Not authorized to delete this ZelfKey");
    }

    return item;
};

const _isPasswordMismatchOrRequiredError = (error) => {
    const code = typeof error?.code === "string" ? error.code : "";
    const message = typeof error?.message === "string" ? error.message.toLowerCase() : "";

    if (code === "ERR_INVALID_PASSWORD" || code === "ERR_PASSWORD_REQUIRED") {
        return true;
    }

    return (
        message.includes("err_invalid_password") ||
        message.includes("err_password_required") ||
        (message.includes("password") && (message.includes("invalid") || message.includes("required")))
    );
};

const _verifyKeyItemOwnership = async (item, data, authToken) => {
    const { zelfProof } = await _extractZelfProofFromItem(item);
    const storedProtection = await resolveRetrieveProtection({
        ...data,
        zelfProof,
        publicData: item?.publicData || data?.publicData,
        protection: item?.publicData?.protection || data?.protection,
        v: item?.publicData?.v ?? data?.v,
    });

    const rawKeyPassword = resolveKeyPasswordInput(data);
    if (protectionRequiresKeyPassword(storedProtection) && isBlankKeyPassword(rawKeyPassword)) {
        throwZelfKeyClientError("ERR_MISSING_PASSWORD");
    }

    const decryptedParams = await decryptKeyCredentials(
        {
            ...data,
            password: rawKeyPassword,
        },
        authToken,
    );

    if (protectionRequiresKeyPassword(storedProtection) && isBlankKeyPassword(decryptedParams.password)) {
        throwZelfKeyClientError("ERR_MISSING_PASSWORD");
    }

    const keyPassword = protectionRequiresKeyPassword(storedProtection) ? decryptedParams.password : undefined;
    const version = resolveEncryptVersion({
        v: item?.publicData?.v ?? data?.v,
        zelfEncryptVersion: item?.publicData?.zelfEncryptVersion ?? data?.zelfEncryptVersion,
        encryptVersion: item?.publicData?.encryptVersion ?? data?.encryptVersion,
        ...(item?.publicData && typeof item.publicData === "object" ? item.publicData : {}),
    });

    const decryptedKey = await ZelfProofModule.decrypt({
        zelfProof,
        faceBase64: decryptedParams.face,
        password: keyPassword,
        os: "DESKTOP",
        ...(version === 4 ? { stack: "v4" } : {}),
    });

    if (decryptedKey?.error) {
        remapZelfKeyCaughtError(decryptedKey.error);
    }

    return decryptedKey;
};

const _tryVerifyOwnershipViaOwnedKey = async (faceBase64, zelfIdPassword, authToken, extraParams = {}) => {
    if (extraParams?.skipKeyFallback) return null;

    let ownedItems;
    try {
        ownedItems = await _listOwnedKeyItems(authToken);
    } catch (_error) {
        return null;
    }

    if (!Array.isArray(ownedItems) || !ownedItems.length) return null;

    const hasKeyPassword = !isBlankKeyPassword(zelfIdPassword);
    const targetProtection = hasKeyPassword ? PROTECTION_FACE_PASSWORD : PROTECTION_FACE;
    const candidate = ownedItems.find(
        (item) =>
            Boolean(item?.url || item?.zelfProof || item?.publicData?.zelfProof) &&
            resolveProtection(item?.publicData?.protection) === targetProtection,
    );

    if (!candidate) return null;

    return _verifyKeyItemOwnership(
        candidate,
        {
            ...extraParams,
            faceBase64,
            masterPassword: zelfIdPassword,
            password: zelfIdPassword,
        },
        authToken,
    );
};

const deleteZelfKey = async (data, authToken) => {
    try {
        const { id, faceBase64 } = data;

        const item = await _assertKeyRecordBelongsToCaller(id, authToken);
        const itemHasProof = Boolean(item?.url || item?.zelfProof || item?.publicData?.zelfProof);
        const itemIsFacePassword = resolveProtection(item?.publicData?.protection) === PROTECTION_FACE_PASSWORD;

        if (itemHasProof && itemIsFacePassword && !data.zelfIdPassword) {
            await _verifyKeyItemOwnership(item, data, authToken);
        } else {
            try {
                await _validateOwnership(faceBase64, resolveZelfIdPasswordForOwnership(data), authToken, {
                    ...data,
                    skipKeyFallback: true,
                });
            } catch (ownershipError) {
                if (itemHasProof && !data.zelfIdPassword && _isPasswordMismatchOrRequiredError(ownershipError)) {
                    await _verifyKeyItemOwnership(item, data, authToken);
                } else {
                    throw ownershipError;
                }
            }
        }

        const result = await IPFS.deleteFiles([id]);

        return {
            result,
            success: true,
            message: "ZelfKey deleted successfully",
        };
    } catch (error) {
        try {
            remapZelfKeyCaughtError(error);
        } catch (mapped) {
            throw mapped;
        }

        throw error;
    }
};

/** The face matched this owner in this request: later steps (limits, metadata) read it from authToken. */
const _adoptProvenOwner = (authToken, owner) => {
    if (!authToken || typeof authToken !== "object") return;
    authToken.tagName = owner.identifier;
    authToken.domain = owner.domain;
};

const _validateOwnership = async (faceBase64, zelfIdPassword, authToken, extraParams = {}) => {
    const owner = extraParams.verifiedOwnerOnly ? verifiedOwnerParts(authToken) : ownerParts(authToken);
    const sessionParams = {
        domain: owner.domain,
        faceBase64,
        password: zelfIdPassword,
        tagName: owner.identifier,
        removePGP: extraParams.removePGP || false,
    };

    try {
        // this will throw an error if the tag is not found or the password is incorrect or the face is incorrect
        const decrypted = await TagsModule.decryptTag(sessionParams, authToken);
        _adoptProvenOwner(authToken, owner);
        return decrypted;
    } catch (error) {
        if (!extraParams?.zelfIdPassword && _isPasswordMismatchOrRequiredError(error)) {
            const verifiedViaKey = await _tryVerifyOwnershipViaOwnedKey(faceBase64, zelfIdPassword, authToken, extraParams);
            if (verifiedViaKey) {
                _adoptProvenOwner(authToken, owner);
                return verifiedViaKey;
            }
        }

        remapZelfKeyCaughtError(error);
    }
};

/**
 * A store stands on the face in this request (and the master password when the wallet has one).
 * A new or expired session has no stamp. The face check for the session's claimed Zelf ID
 * stamps that wallet, then the save continues. No face stays ERR_SESSION_NOT_VERIFIED.
 * A device identifier, or a name only in the body, is never the owner (#266).
 * Nothing here reads a cached password or an earlier stamp.
 * @returns {Promise<Object|null>} ownership already proved in this call, or null when the session was already verified
 */
const ensureStoreOwner = async (data, authToken) => {
    if (hasVerifiedStoreOwner(authToken)) {
        verifiedOwnerParts(authToken);
        return null;
    }

    if (!requestHasFace(data)) throwSessionNotVerified();

    const claim = firstNamed(authToken, ["claimedTagName"]);
    if (!claim) throwZelfIdentityRequired();

    const previousTagName = authToken.tagName;
    const previousVerified = authToken.verifiedTagName;

    try {
        const ownership = await _validateOwnership(data.faceBase64, resolveZelfIdPasswordForOwnership(data), authToken, {
            ...data,
            verifiedOwnerOnly: false,
        });

        const SessionModule = require("../../Session/modules/session.module");
        await SessionModule.stampVerifiedFromRecord(authToken, ownership, claim, authToken?.domain || "zelf");

        if (!authToken.verifiedTagName) throwSessionNotVerified();

        return ownership;
    } catch (error) {
        authToken.tagName = previousTagName;
        authToken.verifiedTagName = previousVerified;
        throw error;
    }
};

/**
 * Luhn algorithm for credit card validation
 * @param {string} cardNumber - Credit card number to validate
 * @returns {boolean} - True if valid, false otherwise
 */
const _isValidCreditCard = (cardNumber) => {
    // Remove spaces and dashes
    const cleanNumber = cardNumber.replace(/\s+/g, "").replace(/-/g, "");

    // Check if it's all digits
    if (!/^\d+$/.test(cleanNumber)) {
        return false;
    }

    let sum = 0;
    let isEven = false;

    // Loop through values starting from the rightmost side
    for (let i = cleanNumber.length - 1; i >= 0; i--) {
        let digit = parseInt(cleanNumber.charAt(i));

        if (isEven) {
            digit *= 2;
            if (digit > 9) {
                digit -= 9;
            }
        }

        sum += digit;
        isEven = !isEven;
    }

    return sum % 10 === 0;
};

/**
 * Decode one pinned QR for an item the authenticated tag owns.
 * The list endpoint does not download QRs.
 * @param {{ id: string }} data
 * @param {Object} authToken
 */
const getProof = async (data, authToken) => {
    const { identifier, domain } = ownerParts(authToken);
    const fullTagName = TagsPartsModule.getFullTagName(identifier, domain);

    let item;

    try {
        item = await IPFS.getFileById(data.id);
    } catch (error) {
        throw new Error("404:ZelfKey not found");
    }

    const publicData = item.publicData || {};

    if (!_ownsZelfKey(publicData, fullTagName, domain)) {
        throw new Error("403:Not authorized to read this ZelfKey");
    }

    if (!item.url) {
        throw new Error("404:ZelfKey not found");
    }

    const zelfProofQRCode = await TagsPartsModule.urlToBase64(item.url);

    if (!zelfProofQRCode) {
        throw new Error("400:Failed to read ZelfKey QR");
    }

    const zelfProof = await QRZelfProofExtractor.extractZelfProofFromQR(zelfProofQRCode);

    if (!zelfProof) {
        throw new Error("400:Failed to extract ZelfProof");
    }

    return {
        id: item.id || data.id,
        cid: item.cid,
        zelfProof,
        zelfProofQRCode,
    };
};

const _listOwnedKeyItems = async (authToken) => {
    const { identifier, domain } = ownerParts(authToken);
    const fullTagName = TagsPartsModule.getFullTagName(identifier, domain);
    const items = [];
    const seenIds = new Set();

    for (const category of SUPPORTED_CATEGORIES) {
        for (const prefix of _listCategoryPrefixesForOwner(identifier, domain)) {
            const searchCategory = `${prefix}_${category}`;
            const ipfsResults = await IPFS.filter("category", searchCategory);

            if (!Array.isArray(ipfsResults)) continue;

            for (const row of ipfsResults) {
                const publicData = row.publicData || {};

                if (!_ownsZelfKey(publicData, fullTagName, domain)) continue;

                const rowId = row.id || row.cid;
                if (!rowId || seenIds.has(rowId)) continue;
                seenIds.add(rowId);

                items.push({
                    id: rowId,
                    cid: row.cid,
                    name: row.name,
                    url: row.url,
                    publicData,
                    category,
                });
            }
        }
    }

    return items;
};

const _extractZelfProofFromItem = async (item) => {
    const directProof =
        (typeof item?.zelfProof === "string" && item.zelfProof.trim()) ||
        (typeof item?.publicData?.zelfProof === "string" && item.publicData.zelfProof.trim()) ||
        "";

    if (!item?.url) {
        if (directProof) return { zelfProof: directProof, zelfProofQRCode: item?.zelfProofQRCode || null };
        throw new Error("404:ZelfKey not found");
    }

    const zelfProofQRCode = await TagsPartsModule.urlToBase64(item.url);

    if (!zelfProofQRCode) {
        if (directProof) return { zelfProof: directProof, zelfProofQRCode: item?.zelfProofQRCode || null };
        throw new Error("400:Failed to read ZelfKey QR");
    }

    const zelfProof = await QRZelfProofExtractor.extractZelfProofFromQR(zelfProofQRCode);

    if (!zelfProof) {
        if (directProof) return { zelfProof: directProof, zelfProofQRCode };
        throw new Error("400:Failed to extract ZelfProof");
    }

    return { zelfProof, zelfProofQRCode };
};

const _prepareKeyReencrypt = async (item, faceBase64, oldPassword, newPassword, owner) => {
    const { zelfProof } = await _extractZelfProofFromItem(item);

    const decrypted = await ZelfProofModule.decrypt({
        faceBase64,
        os: "DESKTOP",
        password: oldPassword,
        zelfProof,
        stack: "v4",
    });

    if (decrypted?.error) {
        remapZelfKeyCaughtError(decrypted.error);
    }

    const publicData = stampV4PublicData(
        withVerifiedKeyOwner(
            {
                ...(decrypted.publicData || item.publicData || {}),
                protection: PROTECTION_FACE_PASSWORD,
            },
            owner,
        ),
    );

    const identifier = item.name || item.publicData?.timestamp || item.id;

    const { zelfProof: nextProof } = await ZelfProofModule.encrypt({
        _id: identifier,
        addServerPassword: false,
        faceBase64,
        metadata: decrypted.metadata,
        publicData,
        password: newPassword,
        tolerance: "REGULAR",
        stack: "v4",
    });

    const zelfProofQRCode = await QRZelfProofExtractor.generateQRFromZelfProof(nextProof);

    return {
        oldId: item.id,
        filename: item.name || identifier,
        publicData,
        zelfProof: nextProof,
        zelfProofQRCode,
    };
};

/**
 * Re-encrypt every `face_password` key with a new master password.
 * Atomic: preparation and pinning must all succeed, or no IPFS records are replaced.
 * @param {Object} data
 * @param {string} data.faceBase64
 * @param {string} data.oldMasterPassword
 * @param {string} data.newMasterPassword
 * @param {boolean} [data.removePGP]
 * @param {Object} authToken
 * @returns {Promise<Object>}
 */
const changeMasterPassword = async (data, authToken) => {
    const owner = verifiedOwnerParts(authToken);
    const { faceBase64, oldMasterPassword, newMasterPassword, removePGP } = data;

    const oldDecrypted = await TagsPartsModule.decryptParams(
        {
            password: oldMasterPassword,
            faceBase64,
            removePGP,
        },
        authToken,
    );

    const { password: newPassword } = await TagsPartsModule.decryptParams(
        {
            password: newMasterPassword,
            removePGP,
        },
        authToken,
    );

    if (!oldDecrypted.password) {
        throw new Error("409:old_master_password_required");
    }

    if (!newPassword) {
        throw new Error("409:new_master_password_required");
    }

    if (oldDecrypted.password === newPassword) {
        throw new Error("409:new_master_password_must_differ");
    }

    const ownedItems = await _listOwnedKeyItems(authToken);
    const targets = ownedItems.filter(
        (item) => resolveProtection(item.publicData?.protection) === PROTECTION_FACE_PASSWORD,
    );

    try {
        await _validateOwnership(faceBase64, resolveZelfIdPasswordForOwnership(data), authToken, {
            ...data,
            skipKeyFallback: targets.length > 0,
            verifiedOwnerOnly: true,
        });
    } catch (ownershipError) {
        if (!targets.length || data.zelfIdPassword || !_isPasswordMismatchOrRequiredError(ownershipError)) {
            throw ownershipError;
        }
    }

    if (!targets.length) {
        return {
            success: true,
            message: "No face_password keys to update",
            updatedCount: 0,
            skippedCount: ownedItems.length,
            updated: [],
        };
    }

    const prepared = [];

    for (const item of targets) {
        try {
            const payload = await _prepareKeyReencrypt(
                item,
                oldDecrypted.face,
                oldDecrypted.password,
                newPassword,
                owner,
            );
            prepared.push({ item, payload });
        } catch (error) {
            console.error("changeMasterPassword prepare failed", { id: item.id, error });

            try {
                remapZelfKeyCaughtError(error);
            } catch (mapped) {
                if (typeof mapped?.message === "string" && /^\d{3}:ERR_/.test(mapped.message)) {
                    throw mapped;
                }
            }

            throw new Error("409:failed_to_prepare_master_password_change");
        }
    }

    const pinned = [];

    try {
        for (const entry of prepared) {
            const pin = await IPFS.pinFile(
                entry.payload.zelfProofQRCode,
                entry.payload.filename,
                null,
                entry.payload.publicData,
            );

            pinned.push({
                oldId: entry.item.id,
                newId: pin.id || pin.ID,
            });
        }

        await IPFS.deleteFiles(prepared.map((entry) => entry.item.id));
    } catch (error) {
        if (pinned.length) {
            const rollbackIds = pinned.map((entry) => entry.newId).filter(Boolean);
            if (rollbackIds.length) {
                try {
                    await IPFS.deleteFiles(rollbackIds);
                } catch (rollbackError) {
                    console.error("changeMasterPassword rollback failed", rollbackError);
                }
            }
        }

        console.error("changeMasterPassword apply failed", error);
        throw new Error("409:failed_to_apply_master_password_change");
    }

    return {
        success: true,
        message: "Master password updated for face_password keys",
        updatedCount: prepared.length,
        skippedCount: ownedItems.length - prepared.length,
        updated: prepared.map((entry) => ({
            id: entry.item.id,
            category: entry.item.category,
            protection: PROTECTION_FACE_PASSWORD,
            publicData: entry.payload.publicData,
        })),
    };
};

const purchaseExtraSlot = async (data, authUser) => {
    await _validateOwnership(data.faceBase64, resolveZelfIdPasswordForOwnership(data), authUser, data);
    return PlanLimits.purchaseExtraSlot(data, authUser);
};

const getVaultLimits = async (authUser) => {
    PlanLimits.requireZelfIdentity(authUser);
    const [passwords, zotp] = await Promise.all([
        listData({ category: "password" }, authUser),
        listData({ category: "zotp" }, authUser),
    ]);

    return PlanLimits.getPlanUsage(authUser, {
        password: passwords.totalCount || 0,
        zotp: zotp.totalCount || 0,
    });
};

const summarizeData = async (_data, authToken) => {
    const { identifier, domain } = ownerParts(authToken);
    const fullTagName = TagsPartsModule.getFullTagName(identifier, domain);
    const counts = {
        password: 0,
        credit_card: 0,
        notes: 0,
        contact: 0,
        zotp: 0,
    };

    await Promise.all(
        SUPPORTED_CATEGORIES.map(async (category) => {
            const searchCategory = `${fullTagName}_${category}`;
            const ipfsResults = await IPFS.filter("category", searchCategory);
            const matched = Array.isArray(ipfsResults)
                ? ipfsResults.filter((item) => (item.publicData || {}).category === searchCategory)
                : [];
            counts[category] = matched.length;
        }),
    );

    return {
        totalCount: Object.values(counts).reduce((sum, count) => sum + count, 0),
        counts,
    };
};

module.exports = {
    createMetadataAndPublicData,
    storeData,
    storePasswordsBulk,
    retrieveData,
    retrieveZOTPsBulk,
    retrievePasswordsBulk,
    previewData,
    createNFTReadyData,
    listData,
    getProof,
    listAllData,
    listDataForDashboard,
    listAllDataForDashboard,
    summarizeData,
    getVaultLimits,
    purchaseExtraSlot,
    deleteZelfKey,
    changeMasterPassword,
    resolveProtection,
    resolveRetrieveProtection,
    resolveKeyPasswordInput,
    resolveZelfIdPasswordForOwnership,
    decryptKeyCredentials,
    protectionRequiresKeyPassword,
    remapZelfKeyCaughtError,
    canonicalZelfKeyOwnerRef,
    _ownsZelfKey,
};
