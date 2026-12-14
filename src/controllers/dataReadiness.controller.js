const { getDataReadiness } = require("../services/dataReadiness.service");

exports.get = async (req, res, next) => {
  try {
    if (!req.user.hasRole("ADMIN")) {
      return res
        .status(403)
        .json({ ok: false, message: "Hanya admin yang dapat melihat kelengkapan data" });
    }
    return res.json({ ok: true, data: await getDataReadiness() });
  } catch (err) {
    next(err);
  }
};
