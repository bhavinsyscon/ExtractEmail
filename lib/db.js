// DATABASE
// The ONLY place that decides which database is used: DB_NAME in .env.
//   testing:     DB_NAME=sysconTE
//   production:  DB_NAME=Syscon
// Mailbox settings, master data and new enquiries all come from / go to this one database.

const mssql = require("mssql");

function connect(database = process.env.DB_NAME) {
  if (!database) throw new Error("DB_NAME is not set in .env");
  return new mssql.ConnectionPool({
    server: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 1433),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database,
    options: { encrypt: false, trustServerCertificate: true },
  }).connect();
}

module.exports = { connect, mssql };
