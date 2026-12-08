const { getPending } = require("../services/sekretariatDashboard.service");

exports.getPendingActions = async (req, res, next) => {
  try {
    if (!req.user.hasRole("SEKRETARIAT")) {
      return res
        .status(403)
        .json({ ok: false, message: "Only sekretariat can access this endpoint" });
    }

    return res.json({ ok: true, data: await getPending() });
  } catch (err) {
    next(err);
  }
};
