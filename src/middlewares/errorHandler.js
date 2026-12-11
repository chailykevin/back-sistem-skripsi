const crypto = require("crypto");
const { CustomError } = require("../errors/customError");

const GENERIC_MESSAGE = "Terjadi kesalahan pada server. Silakan coba lagi atau hubungi admin.";
// No 0/O or 1/I, so a code read out over the phone can't be misheard.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function newErrorCode() {
  let code = "";
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

// Errors our own code raises carry an explicit statusCode and a message written for the user.
// Anything without one (MySQL, Puppeteer, TypeError, ...) is an internal failure: log it under a
// reference code the user can quote, never send its text. Request bodies are never logged: they
// hold base64 files and passwords.
module.exports = (err, req, res, next) => {
  // body-parser attaches the raw request body to its parse errors.
  if (err && typeof err === "object" && "body" in err) delete err.body;

  if (err instanceof CustomError) {
    console.error(err);
    if (res.headersSent) return next(err);
    return res.status(err.statusCode).json(err.errorData);
  }

  const status = Number(err?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status <= 599 && err.message) {
    console.error(err);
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
