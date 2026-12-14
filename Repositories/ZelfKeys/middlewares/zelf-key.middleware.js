const { string, validate, boolean, stringEnum, object, array, stringOrNumber } = require("../../../Core/JoiUtils");
const { TOKEN_TYPES } = require("../../../Core/jwt-claims");
const { errorHandler } = require("../../../Core/http-handler");
const PlanLimits = require("../modules/zelf-key-plan-limits.module");
const Session = require("../../Session/models/session.model");
const { normalizeZelfName } = require("../../Tags/modules/zelf-name.util");
const ZelfKeyZotpModule = require("../modules/zelf-key-zotp.module");
const { ZOTP_ALGORITHMS } = ZelfKeyZotpModule;

/**
 * ZelfKey Middleware - Business logic validation for password manager operations
 * @author Miguel Trevino <miguel@zelf.world>
 */

const SUPPORTED_CATEGORIES = ["password", "notes", "credit_card", "contact", "zotp"];

/** Key protection modes exposed as `publicData.protection`. */
const CARD_HOLDER_NAME_PATTERN = /^(?=.*\p{L})[\p{L}\p{M}\u200C\u200D '\u2019.\u00B7\u30FB-]+$/u;

const PROTECTION_MODES = ["face", "face_password"];
const PROTECTION_FACE = "face";
const PROTECTION_FACE_PASSWORD = "face_password";

/** Maximum credentials per bulk password import request. */
const BULK_PASSWORDS_MAX = 100;

/** Maximum zOTP records opened with one face capture ("Show codes" in the apps). */
const BULK_ZOTP_RETRIEVE_MAX = 50;

/** Maximum passwords opened with one face capture (password export). */
const BULK_PASSWORD_RETRIEVE_MAX = 50;

const protectionField = stringEnum(PROTECTION_MODES).optional();

const respondMissingMasterPassword = (ctx) => {
	ctx.status = 400;
	ctx.body = { message: "ERR_MISSING_PASSWORD", code: "ERR_MISSING_PASSWORD" };
};

const ensureStoreMasterPasswordForProtection = (body) => {
	const protection = body?.protection === PROTECTION_FACE_PASSWORD ? PROTECTION_FACE_PASSWORD : PROTECTION_FACE;

	if (protection !== PROTECTION_FACE_PASSWORD) {
		return true;
	}

	const masterPassword = typeof body?.masterPassword === "string" ? body.masterPassword.trim() : "";

	return masterPassword.length > 0;
};

/**
 * Whitespace-only is an empty key password. Passwords that contain any
 * non-whitespace character are left unchanged, including surrounding spaces.
 */
const blankKeyPasswordToEmpty = (value) => {
	if (typeof value !== "string") return value;
	return value.trim() === "" ? "" : value;
};

const optionalKeyPassword = () => string().optional().allow("").custom((value) => blankKeyPasswordToEmpty(value));

const requestProtection = (body) => body?.publicData?.protection ?? body?.protection;

const ensureRetrieveKeyPasswordForProtection = (body) => {
	if (requestProtection(body) !== PROTECTION_FACE_PASSWORD) {
		return true;
	}

	const raw = body?.masterPassword ?? body?.password;
	const keyPassword = typeof raw === "string" ? raw.trim() : "";

	return keyPassword.length > 0;
};

const applyRetrieveKeyPasswordNormalization = (body, validated) => {
	if (!body || !validated) return;

	if (typeof body.password === "string") {
		body.password = validated.password;
	}

	if (typeof body.masterPassword === "string") {
		body.masterPassword = validated.masterPassword;
	}
};

const passwordCredentialSchema = {
	alias: string().optional().allow("").max(50),
	website: string().required(),
	username: string().required(),
	password: string().required(),
	folder: string().optional().allow(""),
	insideFolder: boolean().optional().allow(false),
	notes: string().optional().allow(""),
	protection: protectionField,
	id: string().optional().allow(""),
	cid: string().optional().allow(""),
	recordId: string().optional().allow(""),
};

const schemas = {
	password: {
		// Nombre opcional para reconocer la credencial en el listado (#507).
		alias: string().optional().allow("").max(50),
		website: string().required(),
		username: string().required(),
		password: string().required(),
		folder: string().optional().allow(""),
		insideFolder: boolean().optional().allow(false),
		notes: string().optional().allow(""),
		faceBase64: string().required(),
		masterPassword: string().optional().allow(""),
		zelfIdPassword: string().optional().allow(""),
		protection: protectionField,
		id: string().optional().allow(""),
		cid: string().optional().allow(""),
		recordId: string().optional().allow(""),
		// Import/migration only. Manual saves omit it and still stop at the plan cap.
		allowPlanOverflow: boolean().optional(),
	},
	bulkPasswords: {
		faceBase64: string().required(),
		masterPassword: string().optional().allow(""),
		zelfIdPassword: string().optional().allow(""),
		removePGP: boolean().optional(),
		protection: protectionField,
		allowPlanOverflow: boolean().optional(),
		// One id for every batch of the same import; the face gate accepts the same capture again
		// for that import only (zelf-extension#209).
		importId: string().optional().pattern(/^[A-Za-z0-9_-]{8,64}$/),
		// Rows are validated one by one in the module, so a bad row comes back in
		// `failed[]` with its index instead of rejecting the whole batch with 409.
		passwords: array().items(object().unknown(true)).min(1).max(BULK_PASSWORDS_MAX).required(),
	},
	zotp: {
		username: string().required(),
		setupKey: string().required(),
		issuer: string().required(),
		algorithm: string().optional(),
		digits: stringOrNumber().optional(),
		period: stringOrNumber().optional(),
		// One id for every account of the same import; the face gate accepts the same capture again
		// for that import only, as in bulkPasswords.
		importId: string().optional().pattern(/^[A-Za-z0-9_-]{8,64}$/),
		folder: string().optional().allow(""),
		insideFolder: boolean().optional().allow(false),
		faceBase64: string().required(),
		masterPassword: string().optional().allow(""),
		zelfIdPassword: string().optional().allow(""),
		protection: protectionField,
		id: string().optional().allow(""),
		cid: string().optional().allow(""),
		recordId: string().optional().allow(""),
	},
	notes: {
		title: string().min(1).max(100).required(),
		keyValuePairs: object().required(),
		faceBase64: string().required(),
		folder: string().optional().allow(""),
		insideFolder: boolean().optional().allow(false),
		masterPassword: string().optional().allow(""),
		zelfIdPassword: string().optional().allow(""),
		protection: protectionField,
	},
	creditCard: {
		alias: string().optional().allow("").max(50),
		// Same rule as the iOS/Android apps (CardHolderName, #574): letters of any script with
		// their combining marks (and ZWNJ/ZWJ), spaces, and ' ’ - . · ・ — at least one letter.
		cardName: string().trim().pattern(CARD_HOLDER_NAME_PATTERN).required(),
		cardNumber: string().required(),
		expiryMonth: stringEnum(["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"]).required(),
		expiryYear: string().length(4).required(),
		cvv: string().required(),
		bankName: string().required(),
		faceBase64: string().required(),
		folder: string().optional().allow(""),
		insideFolder: boolean().optional().allow(false),
		masterPassword: string().optional().allow(""),
		zelfIdPassword: string().optional().allow(""),
		protection: protectionField,
	},
	changeMasterPassword: {
		faceBase64: string().required(),
		oldMasterPassword: string().required(),
		newMasterPassword: string().required(),
		password: string().optional().allow(""),
		zelfIdPassword: string().optional().allow(""),
		removePGP: boolean().optional(),
	},
	retrieve: {
		zelfProof: string().required(),
		faceBase64: string().required(),
		password: optionalKeyPassword(),
		masterPassword: optionalKeyPassword(),
		// Required for password/notes/cards transport encryption (enforced in the module once the
		// stored type is known); zOTP metadata is returned as-is, so Android/iOS don't send it
		clientPublicKey: string().optional().allow(""),
		type: string().optional().allow(""),
		v: string().optional().allow(""),
		removePGP: boolean().optional(),
		publicData: object().optional(),
		protection: protectionField,
		id: string().optional().allow(""),
	},
	retrieveZOTPs: {
		faceBase64: string().required(),
		password: optionalKeyPassword(),
		masterPassword: optionalKeyPassword(),
		removePGP: boolean().optional(),
		items: array()
			.items(
				object({
					zelfProof: string().required(),
					v: string().optional().allow(""),
				})
			)
			.min(1)
			.max(BULK_ZOTP_RETRIEVE_MAX)
			.required(),
	},
	retrievePasswords: {
		faceBase64: string().required(),
		password: optionalKeyPassword(),
		masterPassword: optionalKeyPassword(),
		// Passwords always travel encrypted to this key, as on /retrieve.
		clientPublicKey: string().required(),
		removePGP: boolean().optional(),
		items: array()
			.items(
				object({
					zelfProof: string().required(),
					v: string().optional().allow(""),
					// Row id from the list: lets the server apply the plan lock, as /retrieve does with `id`.
					id: string().optional().allow(""),
				})
			)
			.min(1)
			.max(BULK_PASSWORD_RETRIEVE_MAX)
			.required(),
	},
	preview: {
		zelfProof: string().required(),
		faceBase64: string().required(),
	},
	list: {
		category: stringEnum(SUPPORTED_CATEGORIES).required(),
		tagName: string().optional(),
	},
	proof: {
		id: string().required(),
	},
	listAll: {
		tagName: string().optional(),
	},
	listDashboard: {
		identifier: string().required().pattern(/^.+\..+$/),
		category: stringEnum(SUPPORTED_CATEGORIES).optional(),
	},
	listAllDashboard: {
		identifier: string().required().pattern(/^.+\..+$/),
	},
	domainList: {
		domain: string().optional().allow(""),
		page: string().optional().pattern(/^\d+$/),
		pageSize: string().optional().pattern(/^\d+$/),
		type: stringEnum(SUPPORTED_CATEGORIES).optional(),
		owner: string().optional().allow("").max(200),
		search: string().optional().allow("").max(200),
	},
	purchaseSlot: {
		kind: stringEnum(["password", "zotp", "2fa"]).required(),
		idempotencyKey: string().min(8).max(128).pattern(/^[A-Za-z0-9._:-]+$/).required(),
		faceBase64: string().required(),
		password: string().optional().allow(""),
		masterPassword: string().optional().allow(""),
		zelfIdPassword: string().optional().allow(""),
	},
	delete: {
		id: string().required(),
		faceBase64: string().required(),
		password: string().optional().allow(""),
		masterPassword: string().optional().allow(""),
		zelfIdPassword: string().optional().allow(""),
	},
};

/**
 * Store password validation middleware
 */
const storePasswordValidation = async (ctx, next) => {
	const valid = validate(schemas.password, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	if (!ensureStoreMasterPasswordForProtection(ctx.request.body)) {
		respondMissingMasterPassword(ctx);
		return;
	}

	await next();
};

/**
 * Bulk store passwords validation middleware
 */
const storePasswordsBulkValidation = async (ctx, next) => {
	const valid = validate(schemas.bulkPasswords, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	if (!ensureStoreMasterPasswordForProtection(ctx.request.body)) {
		respondMissingMasterPassword(ctx);
		return;
	}

	await next();
};

/**
 * Store ZOTP validation middleware
 */
const storeZOTPValidation = async (ctx, next) => {
	const valid = validate(schemas.zotp, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	const setupKeyResult = ZelfKeyZotpModule.normalizeSetupKey(ctx.request.body.setupKey);
	if (!setupKeyResult.normalized) {
		ctx.status = 409;
		ctx.body = {
			code: setupKeyResult.code,
			validationError: setupKeyResult.message,
		};
		return;
	}

	const totpParams = ZelfKeyZotpModule.resolveZotpTotpParams(ctx.request.body);
	if (totpParams.error) {
		ctx.status = 409;
		ctx.body = {
			code: totpParams.error.code,
			validationError: totpParams.error.message,
		};
		return;
	}

	ctx.request.body.setupKey = setupKeyResult.normalized;
	ctx.request.body.algorithm = totpParams.algorithm;
	ctx.request.body.digits = totpParams.digits;
	ctx.request.body.period = totpParams.period;

	if (!ensureStoreMasterPasswordForProtection(ctx.request.body)) {
		respondMissingMasterPassword(ctx);
		return;
	}

	await next();
};

/**
 * Store notes validation middleware
 */
const storeNotesValidation = async (ctx, next) => {
	const valid = validate(schemas.notes, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	if (!ensureStoreMasterPasswordForProtection(ctx.request.body)) {
		respondMissingMasterPassword(ctx);
		return;
	}

	// Additional business logic: validate key-value pairs
	const { keyValuePairs } = ctx.request.body;
	const pairs = Object.entries(keyValuePairs || {});

	if (pairs.length === 0) {
		ctx.status = 409;
		ctx.body = { validationError: "At least one key-value pair is required" };
		return;
	}

	// Validate maximum number of key-value pairs
	if (pairs.length > 10) {
		ctx.status = 409;
		ctx.body = { validationError: "Maximum 10 key-value pairs allowed" };
		return;
	}

	// Validate each key-value pair
	for (const [key, value] of pairs) {
		if (!key || key.trim().length === 0) {
			ctx.status = 409;
			ctx.body = { validationError: "Key names cannot be empty" };
			return;
		}
		if (key.length > 50) {
			ctx.status = 409;
			ctx.body = { validationError: "Key names cannot exceed 50 characters" };
			return;
		}
		if (typeof value !== "string" || value.length > 1000) {
			ctx.status = 409;
			ctx.body = { validationError: "Values must be strings and cannot exceed 1000 characters" };
			return;
		}
	}

	await next();
};

/**
 * Store credit card validation middleware
 */
const storeCreditCardValidation = async (ctx, next) => {
	const valid = validate(schemas.creditCard, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	if (!ensureStoreMasterPasswordForProtection(ctx.request.body)) {
		respondMissingMasterPassword(ctx);
		return;
	}

	// Additional business logic: validate credit card number format
	const { expiryMonth, expiryYear } = ctx.request.body;

	// Validate expiry date
	const currentYear = new Date().getFullYear();
	const currentMonth = new Date().getMonth() + 1;

	if (parseInt(expiryYear) < currentYear || (parseInt(expiryYear) === currentYear && parseInt(expiryMonth) < currentMonth)) {
		ctx.status = 409;
		ctx.body = { validationError: "Credit card has expired" };
		return;
	}

	await next();
};

/**
 * Retrieve data validation middleware
 */
const retrieveValidation = async (ctx, next) => {
	const valid = validate(schemas.retrieve, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	applyRetrieveKeyPasswordNormalization(ctx.request.body, valid.value);

	if (!ensureRetrieveKeyPasswordForProtection(ctx.request.body)) {
		respondMissingMasterPassword(ctx);
		return;
	}

	await next();
};

/**
 * Bulk zOTP retrieve validation: one face for several records. Protection is read from each
 * stored proof in the module, so a missing password comes back per record.
 */
const retrieveZOTPsValidation = async (ctx, next) => {
	const valid = validate(schemas.retrieveZOTPs, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	applyRetrieveKeyPasswordNormalization(ctx.request.body, valid.value);

	await next();
};

/**
 * Bulk password retrieve validation (export): one face for several passwords, each one encrypted
 * to the client's key. Protection is read from each stored proof in the module.
 */
const retrievePasswordsValidation = async (ctx, next) => {
	const valid = validate(schemas.retrievePasswords, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	applyRetrieveKeyPasswordNormalization(ctx.request.body, valid.value);

	await next();
};

const proofValidation = async (ctx, next) => {
	const valid = validate(schemas.proof, ctx.request.query);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	await next();
};

const listValidation = async (ctx, next) => {
	const valid = validate(schemas.list, ctx.request.query);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	if (!(await requireVerifiedWallet(ctx))) return;

	await next();
};

const listAllValidation = async (ctx, next) => {
	const valid = validate(schemas.listAll, ctx.request.query);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	if (!(await requireVerifiedWallet(ctx))) return;

	await next();
};

// Staff and lawyer tokens are signed by the server at login with their account type.
const DASHBOARD_PRIVILEGED_ACCOUNTS = new Set(["staff", "staff_account", "lawyer", "lawyer_account"]);

const isDashboardPrivileged = (authUser = {}) => {
	const accountType = authUser.accountType || authUser.publicData?.accountType || "";
	if (!DASHBOARD_PRIVILEGED_ACCOUNTS.has(accountType)) return false;
	if (authUser.typ === TOKEN_TYPES.staff && String(accountType).startsWith("staff")) return true;
	if (authUser.typ === TOKEN_TYPES.lawyer && String(accountType).startsWith("lawyer")) return true;
	return !authUser.typ && Number.isFinite(authUser.exp);
};

/**
 * Dashboard list validation - requires identifier (user.domain format).
 * Anyone who is not staff/lawyer needs a face-verified session for the requested identifier:
 * the session tagName is client-supplied, so without this a session claiming another name
 * (or a verified wallet querying another wallet's identifier) could read that wallet's metadata.
 */
const listDashboardValidation = async (ctx, next) => {
	const valid = validate(schemas.listDashboard, ctx.request.query);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	if (
		!isDashboardPrivileged(ctx.state.user) &&
		!(await requireVerifiedWallet(ctx, { requestedIdentifier: ctx.request.query?.identifier }))
	) {
		return;
	}

	await next();
};

/**
 * Dashboard list-all validation - requires identifier (user.domain format)
 */
const listAllDashboardValidation = async (ctx, next) => {
	const valid = validate(schemas.listAllDashboard, ctx.request.query);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	if (
		!isDashboardPrivileged(ctx.state.user) &&
		!(await requireVerifiedWallet(ctx, { requestedIdentifier: ctx.request.query?.identifier }))
	) {
		return;
	}

	await next();
};

/**
 * Preview data validation middleware
 */
const domainListValidation = async (ctx, next) => {
	const valid = validate(schemas.domainList, ctx.request.query);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	await next();
};

const previewValidation = async (ctx, next) => {
	const valid = validate(schemas.preview, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	await next();
};

const summaryValidation = async (ctx, next) => {
	if (!(await requireVerifiedWallet(ctx))) return;

	await next();
};

const changeMasterPasswordValidation = async (ctx, next) => {
	const valid = validate(schemas.changeMasterPassword, ctx.request.body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	await next();
};

const requireZelfIdentity = (ctx) => {
	// Slots are paid with a face check in the same request, so a claimed name is enough to reach it.
	// The module verifies that face for the claimed name before anything is charged.
	const user = ctx.state.user || {};
	const name = [user.verifiedTagName, user.tagName, user.claimedTagName].find((value) => typeof value === "string" && value.trim());
	if (name) return true;

	ctx.status = 401;
	ctx.body = {
		message: "Authenticated Zelf identity is required",
		code: "ERR_ZELF_IDENTITY_REQUIRED",
	};
	return false;
};

/**
 * Ownership is the server stamp `verifiedTagName` written after a matching decrypt.
 * The JWT tagName and the session's client tagName are not proof of that wallet.
 */
const requireVerifiedWallet = async (ctx, options = {}) => {
	const authUser = ctx.state.user;
	if (!authUser?.session) {
		ctx.status = 401;
		ctx.body = { message: "A verified session is required", code: "ERR_SESSION_REQUIRED" };
		return false;
	}

	const session = await Session.findById(authUser.session).lean();
	if (!session || session.status !== "active") {
		ctx.status = 401;
		ctx.body = { message: "A verified session is required", code: "ERR_SESSION_REQUIRED" };
		return false;
	}

	const domain = authUser.domain || session.domain || "zelf";
	const verified = normalizeZelfName(session.verifiedTagName, domain);
	const tokenWallet = normalizeZelfName(authUser.tagName, domain);
	const expired = session.verifiedUntil && new Date(session.verifiedUntil).getTime() <= Date.now();

	if (!verified.zelfName || expired) {
		ctx.status = 403;
		ctx.body = {
			message: "Session is not verified for this wallet",
			code: "ERR_SESSION_NOT_VERIFIED",
		};
		return false;
	}

	if (tokenWallet.zelfName && tokenWallet.zelfName !== verified.zelfName) {
		ctx.status = 403;
		ctx.body = { message: "Session is not the owner of this wallet", code: "ERR_SESSION_OWNER_MISMATCH" };
		return false;
	}

	if (options.requestedIdentifier) {
		const requested = normalizeZelfName(options.requestedIdentifier, verified.domain);
		if (!requested.zelfName || requested.zelfName !== verified.zelfName) {
			ctx.status = 403;
			ctx.body = { message: "Session is not the owner of this wallet", code: "ERR_SESSION_OWNER_MISMATCH" };
			return false;
		}
	}

	ctx.state.user = {
		...authUser,
		tagName: verified.tagName,
		domain: verified.domain,
	};

	return true;
};

const limitsValidation = async (ctx, next) => {
	if (!(await requireVerifiedWallet(ctx))) return;
	await next();
};

const sendPlanLimitError = (ctx, error) => {
	const handled = errorHandler(error);
	ctx.status = handled.status;
	ctx.body = {
		message: handled.message,
		code: handled.code,
		...(error?.details && typeof error.details === "object" ? error.details : {}),
	};
};

const purchaseSlotValidation = async (ctx, next) => {
	if (!requireZelfIdentity(ctx)) return;

	const body = ctx.request.body || {};

	try {
		PlanLimits.normalizeKind(body.kind);
		PlanLimits.assertIdempotencyKey(body.idempotencyKey);
	} catch (error) {
		sendPlanLimitError(ctx, error);
		return;
	}

	const valid = validate(schemas.purchaseSlot, body);

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	await next();
};

const deleteZelfKeyValidation = async (ctx, next) => {
	const valid = validate(schemas.delete, {
		id: ctx.request.params.id,
		faceBase64: ctx.request.body.faceBase64 || "",
		password: ctx.request.body.password || "",
		masterPassword: ctx.request.body.masterPassword || "",
		zelfIdPassword: ctx.request.body.zelfIdPassword || "",
	});

	if (valid.error) {
		ctx.status = 409;
		ctx.body = { validationError: valid.error.message };
		return;
	}

	await next();
};

module.exports = {
	ZOTP_ALGORITHMS,
	SUPPORTED_CATEGORIES,
	PROTECTION_MODES,
	PROTECTION_FACE,
	PROTECTION_FACE_PASSWORD,
	BULK_PASSWORDS_MAX,
	BULK_ZOTP_RETRIEVE_MAX,
	BULK_PASSWORD_RETRIEVE_MAX,
	ensureStoreMasterPasswordForProtection,
	ensureRetrieveKeyPasswordForProtection,
	blankKeyPasswordToEmpty,
	respondMissingMasterPassword,
	passwordCredentialSchema,
	storePasswordValidation,
	storePasswordsBulkValidation,
	storeZOTPValidation,
	storeNotesValidation,
	storeCreditCardValidation,
	CARD_HOLDER_NAME_PATTERN,
	retrieveValidation,
	retrieveZOTPsValidation,
	retrievePasswordsValidation,
	previewValidation,
	proofValidation,
	listValidation,
	listAllValidation,
	listDashboardValidation,
	listAllDashboardValidation,
	domainListValidation,
	summaryValidation,
	changeMasterPasswordValidation,
	limitsValidation,
	requireVerifiedWallet,
	purchaseSlotValidation,
	deleteZelfKeyValidation,
};
