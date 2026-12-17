const crypto = require("crypto");
const { CustomError } = require("../errors/customError");

const GENERIC_MESSAGE = "Terjadi kesalahan pada server. Silakan coba lagi atau hubungi admin.";
const BUSY_MESSAGE = "Server sedang sibuk. Silakan coba lagi.";
// No 0/O or 1/I, so a code read out over the phone can't be misheard.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function newErrorCode() {
  let code = "";
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

// Comments and backtick names are matched only to be skipped: an apostrophe inside one would
// otherwise shift the quote pairing and leave a value in place.
const SQL_TOKENS =
  /--\s[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|`[^`]*`|'[^'\\]*(?:\\[\s\S][^'\\]*)*(?:'|$)|"[^"\\]*(?:\\[\s\S][^"\\]*)*(?:"|$)|\b\d+(?:\.\d+)?\b/g;

function redactSql(sql) {
  try {
    return sql.replace(SQL_TOKENS, (token) => (/^['"\d]/.test(token) ? "?" : token));
  } catch (_) {
    return "[query removed]";
  }
}

// Errors our own code raises carry an explicit statusCode and a message written for the user.
// Anything without one (MySQL, Puppeteer, TypeError, ...) is an internal failure: log it under a
// reference code the user can quote, never send its text. Request bodies and query values are
// never logged: they hold base64 files and passwords.
module.exports = (err, req, res, next) => {
  // body-parser attaches the raw request body to its parse errors.
  if (err && typeof err === "object" && "body" in err) delete err.body;
  // mysql2 puts the full query, values included, on err.sql.
  if (typeof err?.sql === "string") err.sql = redactSql(err.sql);

  if (err instanceof CustomError) {
    console.error(err);
    if (res.headersSent) return next(err);
    return res.status(err.statusCode).json(err.errorData);
  }

  // Recognised by its code: mysql2 doesn't pass a statusCode on from a failed query.
  if (err?.code === "DB_ACQUIRE_TIMEOUT") {
    console.error(
      `[db busy] ${new Date().toISOString()} ${req.method} ${req.originalUrl} user=${req.user?.id ?? "-"}`,
      err,
    );
    if (res.headersSent) return next(err);
    return res.status(503).json({ ok: false, message: BUSY_MESSAGE });
  }

  const status = Number(err?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status <= 599 && err.message) {
    // Node quotes part of the body in a JSON parse error's message and stack.
    if (err.type === "entity.parse.failed") {
      console.error(`Invalid JSON body: ${req.method} ${req.originalUrl}`);
    } else {
      console.error(err);
    }
    if (res.headersSent) return next(err);
    return res.status(status).json({ ok: false, message: err.message });
  }

  const errorCode = newErrorCode();
  console.error(
    `[error ${errorCode}] ${new Date().toISOString()} ${req.method} ${req.originalUrl} user=${req.user?.id ?? "-"}`,
    err,
  );
  if (res.headersSent) return next(err);
  res.status(500).json({ ok: false, message: `${GENERIC_MESSAGE} (Kode: ${errorCode})`, errorCode });
};
