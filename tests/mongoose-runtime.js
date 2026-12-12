const os = require("os");
const mongoose = require("mongoose");

/**
 * MongoDB driver 7 loads its os adapter with a dynamic import().
 * Jest runs tests in a vm context where that import throws unless
 * --experimental-vm-modules is set, and the driver then sends an empty
 * client metadata document. Supplying the os adapter directly keeps the
 * handshake valid. Node itself can import os, so application startup does
 * not need this.
 */
function withOsAdapter(options) {
	const base = options && typeof options === "object" ? options : {};
	return {
		...base,
		runtimeAdapters: {
			os,
			...(base.runtimeAdapters || {}),
		},
	};
}

function installMongooseRuntimeAdapter() {
	if (mongoose.connect.__zelfOsAdapter) return;

	const originalConnect = mongoose.connect;
	function connect(uri, options, callback) {
		if (typeof options === "function") {
			callback = options;
			options = undefined;
		}
		return originalConnect.call(this, uri, withOsAdapter(options), callback);
	}
	connect.__zelfOsAdapter = true;
	mongoose.connect = connect;

	const originalCreateConnection = mongoose.createConnection;
	function createConnection(uri, options, callback) {
		if (typeof uri === "string") {
			if (typeof options === "function") {
				callback = options;
				options = undefined;
			}
			return originalCreateConnection.call(this, uri, withOsAdapter(options), callback);
		}
		return originalCreateConnection.apply(this, arguments);
	}
	mongoose.createConnection = createConnection;
}

module.exports = {
	installMongooseRuntimeAdapter,
	withOsAdapter,
};
