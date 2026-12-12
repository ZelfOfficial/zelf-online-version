/**
 * Mongoose 9 compatible replacement for mongoose-timestamp@0.6.0.
 * The published plugin calls next() inside pre hooks. Mongoose 9 does not
 * pass next() to pre middleware, so those hooks throw on every save.
 * Field updates match the 0.6.0 plugin: createdAt/updatedAt on save, and
 * updatedAt plus $setOnInsert.createdAt on findOneAndUpdate and update.
 */
function withDefaults(options, fallback) {
	const merged = {};
	for (const key of Object.keys(fallback)) {
		merged[key] = options[key] === undefined ? fallback[key] : options[key];
	}
	return merged;
}

function timestampsPlugin(schema, options) {
	let updatedAt = "updatedAt";
	let createdAt = "createdAt";
	let updatedAtOpts = Date;
	let createdAtOpts = Date;
	const dataObj = {};

	if (options && typeof options === "object") {
		if (typeof options.updatedAt === "string") {
			updatedAt = options.updatedAt;
		} else if (options.updatedAt && typeof options.updatedAt === "object") {
			updatedAtOpts = withDefaults(options.updatedAt, {
				name: updatedAt,
				type: Date,
			});
			updatedAt = updatedAtOpts.name;
		}

		if (typeof options.createdAt === "string") {
			createdAt = options.createdAt;
		} else if (options.createdAt && typeof options.createdAt === "object") {
			createdAtOpts = withDefaults(options.createdAt, {
				name: createdAt,
				type: Date,
			});
			createdAt = createdAtOpts.name;
		}
	}

	dataObj[updatedAt] = updatedAtOpts;

	if (schema.path(createdAt)) {
		schema.add(dataObj);
		schema.virtual(createdAt).get(function () {
			if (this["_" + createdAt]) return this["_" + createdAt];
			return (this["_" + createdAt] = this._id.getTimestamp());
		});
		schema.pre("save", function () {
			if (this.isNew) {
				this[updatedAt] = this[createdAt];
			} else if (this.isModified()) {
				this[updatedAt] = new Date();
			}
		});
	} else {
		dataObj[createdAt] = createdAtOpts;
		schema.add(dataObj);
		schema.pre("save", function () {
			if (!this[createdAt]) {
				this[createdAt] = this[updatedAt] = new Date();
			} else if (this.isModified()) {
				this[updatedAt] = new Date();
			}
		});
	}

	schema.pre("findOneAndUpdate", function () {
		if (this.op === "findOneAndUpdate") {
			this._update = this._update || {};
			this._update[updatedAt] = new Date();
			this._update.$setOnInsert = this._update.$setOnInsert || {};
			this._update.$setOnInsert[createdAt] = new Date();
		}
	});

	schema.pre("update", function () {
		if (this.op === "update") {
			this._update = this._update || {};
			this._update[updatedAt] = new Date();
			this._update.$setOnInsert = this._update.$setOnInsert || {};
			this._update.$setOnInsert[createdAt] = new Date();
		}
	});

	if (!Object.prototype.hasOwnProperty.call(schema.methods, "touch")) {
		schema.methods.touch = function (callback) {
			this[updatedAt] = new Date();
			const pending = this.save();
			if (typeof callback === "function") {
				pending.then(
					(doc) => callback(null, doc),
					(err) => callback(err)
				);
			}
			return pending;
		};
	}
}

module.exports = timestampsPlugin;
