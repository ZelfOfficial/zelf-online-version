const mongoose = require("mongoose");

const mongooseStringQuery = require("mongoose-string-query");

const timestamps = require("../../../Core/mongoose-timestamp");

const bcrypt = require("bcrypt-nodejs");

const SALT_WORK_FACTOR = 10;

const Schema = mongoose.Schema;

const { ObjectId, Date, Number, String, Boolean } = Schema.Types;

//####################################################//
const { requiredEnumField, optionalEnumField, requiredField, refField, defaultField } = require("../../../Core/mongoose-utils");

const SuperAdminSchema = new Schema({
    name: requiredField(String),
    status: requiredEnumField(String, ["invited", "joined", "banned", "inactive"], "joined"),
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
    active: {
        type: Boolean,
        required: true,
        default: true,
    },
    disabled: {
        type: Boolean,
        required: true,
        default: false,
    },
    tokenVersion: {
        type: Number,
        required: true,
        default: 0,
    },
    tokensValidAfter: {
        type: Date,
        required: false,
    },
    isVerified: defaultField(Boolean, false),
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
    apiKey: {
        type: String,
        required: true,
        default: null,
    },
    otp: {
        type: String,
        required: false,
    },
    otpExpiration: {
        type: Date,
        required: false,
    },
});

SuperAdminSchema.pre("save", async function () {
    const user = this;
    const apiKeyModified = user.isModified("apiKey");
    const otpModified = user.isModified("otp");
    // only hash the password if it has been modified (or is new)
    if (!apiKeyModified && !otpModified) return;

    if (apiKeyModified) {
        let salt;
        try {
            salt = await bcryptGenSalt(SALT_WORK_FACTOR);
        } catch (err) {
            throw new Error("Error encrypting the password => " + err);
        }
        user.apiKey = await bcryptHash(user.apiKey, salt);
    }

    if (otpModified && user.otp) {
        const otpSalt = await bcryptGenSalt(SALT_WORK_FACTOR);
        user.otp = await bcryptHash(user.otp, otpSalt);
    }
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
 * @method comparing password to authenticate user
 * @param {string} candidatePassword
 * @param {function} callback
 */
function comparePassword(candidatePassword, callback) {
    bcrypt.compare(candidatePassword, this.password, function (err, isMatch) {
        if (err) return callback(err);

        callback(null, isMatch);
    });
}

/**
 * #model methods
 */
SuperAdminSchema.methods = {
    comparePassword,
    compareOTP,
    isValidApiKey,
};

/**
 * @method comparing password to authenticate user
 * @param {string} incomingOTP
 * @param {function} callback
 */
function compareOTP(incomingOTP, callback) {
    bcrypt.compare(incomingOTP, this.otp, function (err, isMatch) {
        if (err) return callback(err);

        callback(null, isMatch);
    });
}

SuperAdminSchema.plugin(timestamps);

SuperAdminSchema.plugin(mongooseStringQuery);

const SuperAdmin = mongoose.model("SuperAdmin", SuperAdminSchema);

module.exports = SuperAdmin;
