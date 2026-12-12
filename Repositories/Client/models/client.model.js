const mongoose = require("mongoose");

const mongooseStringQuery = require("mongoose-string-query");

const timestamps = require("../../../Core/mongoose-timestamp");

const bcrypt = require("bcrypt-nodejs");

const SALT_WORK_FACTOR = 10;

const Schema = mongoose.Schema;

const { ObjectId, Date, Number, String, Boolean } = Schema.Types;

//####################################################//
const { requiredEnumField, optionalEnumField, requiredField, refField, defaultField } = require("../../../Core/mongoose-utils");

const ClientSchema = new Schema({
	name: requiredField(String),
	status: requiredEnumField(String, ["invited", "joined", "banned"], "joined"),
	avatar: defaultField(String, null),
	countryCode: {
		type: String,
		required: false,
	},
	phone: {
		type: String,
		required: false,
		unique: true,
		index: {
			unique: true,
		},
	},
	email: {
		type: String,
		required: true,
		unique: true,
		index: {
			unique: true,
		},
	},
	biometricValidation: refField(ObjectId, "BiometricValidation"),
	active: {
		type: Boolean,
		required: true,
		default: true,
	},
	isEmailVerified: defaultField(Boolean, false),
	isPhoneVerified: defaultField(Boolean, false),
	isBiometricVerified: defaultField(Boolean, false),
	isVerified: defaultField(Boolean, false),
	notificationSettings: {
		type: ObjectId,
		ref: "NotificationSettings",
		required: false, // it will be required after this ticket
	},
	notes: {
		type: Schema.Types.String,
		required: false,
	},
	JWTPhrase: {
		type: String,
		required: false,
	},
	secretKey: {
		type: String,
		required: false,
		default: null,
	},
	language: {
		type: String,
		required: true,
		default: "en",
	},
	person: {
		type: ObjectId,
		ref: "Person",
		required: false,
	},
	apiKey: {
		type: String,
		required: true,
		default: null,
	},
	apiUsage: {
		type: Number,
		default: 0,
	},
});

ClientSchema.pre("save", async function () {
	const user = this;
	// only hash the password if it has been modified (or is new)
	if (!user.isModified("apiKey")) return;

	let salt;
	try {
		salt = await bcryptGenSalt(SALT_WORK_FACTOR);
	} catch (err) {
		throw new Error("Error encrypting the password => " + err);
	}

	user.apiKey = await bcryptHash(user.apiKey, salt);
});

function bcryptGenSalt(rounds) {
	return new Promise((resolve, reject) => {
		bcrypt.genSalt(rounds, (err, salt) => {
			if (err) reject(err);
			else resolve(salt);
		});
	});
}

function bcryptHash(value, salt) {
	return new Promise((resolve, reject) => {
		bcrypt.hash(
			value,
			salt,
			function () {},
			function (err, hash) {
				if (err) reject(err);
				else resolve(hash);
			}
		);
	});
}

// Method to compare a provided API key with the stored hash
const isValidApiKey = async function (apiKey) {
	return await new Promise((resolve, reject) => {
		bcrypt.compare(apiKey, this.apiKey, function (err, isValid) {
			if (err) return reject(err);

			return resolve(isValid);
		});
	});
};

/**
 * #model methods
 */
ClientSchema.methods = {
	isValidApiKey,
};

ClientSchema.plugin(timestamps);

ClientSchema.plugin(mongooseStringQuery);

const Client = mongoose.model("Client", ClientSchema);

module.exports = Client;
