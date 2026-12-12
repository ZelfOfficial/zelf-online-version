const mongoose = require("mongoose");
const bcrypt = require("bcrypt-nodejs");

const SALT_WORK_FACTOR = 10;

const socialCampaignOTPSchema = new mongoose.Schema(
	{
		email: {
			type: String,
			required: true,
			index: true,
		},
		otp: {
			type: String,
			required: true,
		},
		verified: {
			type: Boolean,
			default: false,
		},
		attempts: {
			type: Number,
			default: 0,
		},
		maxAttempts: {
			type: Number,
			default: 5,
		},
		// TTL field - documents will be automatically deleted after 10 minutes
		expiresAt: {
			type: Date,
			default: Date.now,
		},
		tagName: {
			type: String,
			required: true,
		},
		domain: {
			type: String,
			required: true,
		},
		followedX: {
			type: Boolean,
			default: false,
		},
		xUsername: {
			type: String,
			default: null,
		},
		followedLinkedin: {
			type: Boolean,
			default: false,
		},
		linkedInUsername: {
			type: String,
			default: null,
		},
		status: {
			type: String,
			enum: ["pending", "approved", "rejected"],
			default: "pending",
		},
	},
	{
		timestamps: true,
	}
);

// Hash OTP before saving
socialCampaignOTPSchema.pre("save", function () {
	const record = this;
	// only hash the OTP if it has been modified (or is new)
	if (!record.isModified("otp")) return;

	return new Promise((resolve, reject) => {
		bcrypt.genSalt(SALT_WORK_FACTOR, function (err, salt) {
			if (err) return reject(err);

			// hash the OTP using our new salt
			bcrypt.hash(record.otp, salt, null, function (hashErr, hash) {
				if (hashErr) return reject(hashErr);

				// override the cleartext OTP with the hashed one
				record.otp = hash;
				resolve();
			});
		});
	});
});

/**
 * Method to compare a provided OTP with the stored hash
 * @param {string} candidateOTP - OTP code to compare
 * @returns {Promise<boolean>} True if OTP matches, false otherwise
 */
socialCampaignOTPSchema.methods.compareOTP = function (candidateOTP) {
	return new Promise((resolve, reject) => {
		bcrypt.compare(candidateOTP, this.otp, function (err, isMatch) {
			if (err) return reject(err);
			return resolve(isMatch);
		});
	});
};

// Indexes
socialCampaignOTPSchema.index({ email: 1, verified: 1 });
socialCampaignOTPSchema.index({ createdAt: -1 });

module.exports = mongoose.model("SocialCampaignRecord", socialCampaignOTPSchema);
