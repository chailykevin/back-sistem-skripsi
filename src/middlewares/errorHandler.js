const { CustomError } = require("../errors/customError");

const GENERIC_MESSAGE = "Terjadi kesalahan pada server. Silakan coba lagi atau hubungi admin.";

// Errors our own code raises carry an explicit statusCode and a message written for the user.
// Anything without one (MySQL, Puppeteer, TypeError, ...) is an internal failure: log it, never send it.
module.exports = (err, req, res, next) => {
  console.error(err);

  if (err instanceof CustomError) {
    return res.status(err.statusCode).json(err.errorData);
  }

  const status = Number(err.statusCode);
  if (Number.isInteger(status) && status >= 400 && status <= 599 && err.message) {
    return res.status(status).json({ ok: false, message: err.message });
  }

  res.status(500).json({ ok: false, message: GENERIC_MESSAGE });
};
