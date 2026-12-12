const bcrypt = require("bcrypt-nodejs");
const mongoose = require("mongoose");

const Client = require("../../Repositories/Client/models/client.model");
const SuperAdmin = require("../../Repositories/SuperAdmin/models/super-admin.model");

const LOCAL_TEST_URI = "mongodb://127.0.0.1:27017/zelf_testing";
const BCRYPT_10 = /^\$2a\$10\$/;

const compare = (value, hash) =>
	new Promise((resolve, reject) => {
		bcrypt.compare(value, hash, (err, isMatch) => {
			if (err) reject(err);
			else resolve(isMatch);
		});
	});

describe("Mongoose 9 credential pre-save hooks", () => {
	const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
	const clientEmail = `client-${stamp}@hash-hook.test`;
	const adminEmail = `admin-${stamp}@hash-hook.test`;

	beforeAll(async () => {
		await mongoose.connect(LOCAL_TEST_URI, { serverSelectionTimeoutMS: 5000 });
		if (mongoose.connection.name !== "zelf_testing") {
			throw new Error(`Refusing to write outside zelf_testing (connected to ${mongoose.connection.name})`);
		}
	});

	afterAll(async () => {
		if (mongoose.connection.readyState === 1 && mongoose.connection.name === "zelf_testing") {
			await Client.deleteMany({ email: clientEmail });
			await SuperAdmin.deleteMany({ email: adminEmail });
		}
		if (mongoose.connection.readyState !== 0) {
			await mongoose.disconnect();
		}
	});

	test("client save hashes a new API key with bcrypt cost 10 and leaves it unchanged when other fields change", async () => {
		const plainKey = `client-key-${stamp}`;
		const client = new Client({
			name: "Hash Hook Client",
			email: clientEmail,
			apiKey: plainKey,
		});

		await client.save();

		expect(client.apiKey).not.toBe(plainKey);
		expect(client.apiKey).toMatch(BCRYPT_10);
		expect(await compare(plainKey, client.apiKey)).toBe(true);
		expect(await client.isValidApiKey(plainKey)).toBe(true);
		expect(await client.isValidApiKey("wrong-key")).toBe(false);

		const storedHash = client.apiKey;
		client.name = "Hash Hook Client Updated";
		await client.save();

		const reloaded = await Client.findById(client._id);
		expect(reloaded.apiKey).toBe(storedHash);
		expect(reloaded.name).toBe("Hash Hook Client Updated");
		expect(await compare(plainKey, reloaded.apiKey)).toBe(true);
	});

	test("super-admin save hashes API key and OTP independently and skips hashing when neither field changed", async () => {
		const plainKey = `admin-key-${stamp}`;
		const plainOtp = `otp-${stamp}`;
		const admin = new SuperAdmin({
			name: "Hash Hook Admin",
			email: adminEmail,
			apiKey: plainKey,
			otp: plainOtp,
		});

		await admin.save();

		expect(admin.apiKey).not.toBe(plainKey);
		expect(admin.otp).not.toBe(plainOtp);
		expect(admin.apiKey).toMatch(BCRYPT_10);
		expect(admin.otp).toMatch(BCRYPT_10);
		expect(await compare(plainKey, admin.apiKey)).toBe(true);
		expect(await compare(plainOtp, admin.otp)).toBe(true);
		expect(await admin.isValidApiKey(plainKey)).toBe(true);

		const apiKeyHash = admin.apiKey;
		const otpHash = admin.otp;
		admin.name = "Hash Hook Admin Updated";
		await admin.save();

		let reloaded = await SuperAdmin.findById(admin._id);
		expect(reloaded.apiKey).toBe(apiKeyHash);
		expect(reloaded.otp).toBe(otpHash);

		const nextOtp = `otp-next-${stamp}`;
		reloaded.otp = nextOtp;
		await reloaded.save();

		reloaded = await SuperAdmin.findById(admin._id);
		expect(reloaded.apiKey).toBe(apiKeyHash);
		expect(reloaded.otp).not.toBe(otpHash);
		expect(reloaded.otp).not.toBe(nextOtp);
		expect(reloaded.otp).toMatch(BCRYPT_10);
		expect(await compare(nextOtp, reloaded.otp)).toBe(true);
		expect(await compare(plainOtp, reloaded.otp)).toBe(false);
		expect(await compare(plainKey, reloaded.apiKey)).toBe(true);
	});
});
