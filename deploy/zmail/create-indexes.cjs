// Run once before enabling the new API routes. Never drops existing indexes.
const mongoose = require('mongoose');
const Secur = require('../../Repositories/Secur/models/secur.model');
const Imports = require('../../Repositories/ZelfKeys/models/zelf-key-import.model');
const Mailboxes = require('../../Repositories/ZMail/models/mailbox.model');
(async () => {
    if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required');
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });
    const topology = await mongoose.connection.db.admin().command({ hello: 1 });
    if (!topology.setName && topology.msg !== 'isdbgrid') throw new Error('Enterprise recovery requires a MongoDB replica set or sharded cluster');
    for (const model of [...Object.values(Secur), Imports, Mailboxes]) { await model.createIndexes(); console.log(`Indexes ready: ${model.collection.name}`); }
})().catch(error => { console.error(error.code ? `Index creation failed (code ${error.code}); inspect the database before enabling traffic.` : 'Index creation failed; verify MONGODB_URI, replica set and database access.'); process.exitCode = 1; })
    .finally(() => mongoose.disconnect());
