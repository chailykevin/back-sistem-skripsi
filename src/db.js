const mysql = require("mysql2/promise");

// One pool for the whole app. Each running copy of the backend opens its own, so copies x limit must
// stay well under the MySQL server's max_connections.
const CONNECTION_LIMIT = Math.max(1, Number.parseInt(process.env.DB_CONNECTION_LIMIT, 10) || 10);

// mysql2 waits for a free connection without a time limit, so requests that wait for each other's
// connections would freeze the whole server. Give up after this long instead: the request gets a 503
// (errorHandler.js) and lets go of the connection it holds.
const ACQUIRE_TIMEOUT_MS = 10000;

// query() and execute() of the pool take their connection through getConnection too.
function limitAcquireWait(pool) {
  const core = pool.pool;
  const getConnection = core.getConnection.bind(core);
  core.getConnection = (cb) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`No database connection available within ${ACQUIRE_TIMEOUT_MS} ms`);
      err.code = "DB_ACQUIRE_TIMEOUT";
      cb(err);
    }, ACQUIRE_TIMEOUT_MS);
    return getConnection((err, conn) => {
      clearTimeout(timer);
      // Nobody waits for this one any more: pass it on.
      if (timedOut) return conn?.release();
      return cb(err, conn);
    });
  };
  return pool;
}

function createPool() {
  return limitAcquireWait(mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD ?? "",
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: CONNECTION_LIMIT,
    maxIdle: CONNECTION_LIMIT,
    idleTimeout: 5000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    queueLimit: 0,
  }));
}

// Vercel keeps `global` alive across invocations on the same warm serverless
// instance, but re-imports this module fresh on every cold start. Without
// caching on `global`, each cold start created a brand-new pool that was
// never closed, so old pools' connections piled up against Aiven's
// max-connections cap over time.
if (!global.__mysqlPool) {
  global.__mysqlPool = createPool();
}

module.exports = global.__mysqlPool;
