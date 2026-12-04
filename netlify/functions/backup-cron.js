// Runs every hour on Netlify (see netlify.toml) and sends the automatic backups that are due.
const mongoose = require('mongoose');
const app = require('../../server');
let conn;
const connect = () => conn || (conn = mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 }).catch(e => { conn = null; throw e; }));
exports.handler = async (event, context) => {
  if (context) context.callbackWaitsForEmptyEventLoop = false;
  try { await connect(); const r = await app.runDueBackups(); return { statusCode: 200, body: JSON.stringify(r) }; }
  catch (e) { return { statusCode: 500, body: JSON.stringify({ error: e.message }) }; }
};
