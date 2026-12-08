const { getLecturerNidn } = require("../utils/identity");
const service = require("../services/lecturerDashboard.service");

exports.getDashboard = async (req, res, next) => {
  try {
    if (!req.user.hasRole("LECTURER")) {
      return res.status(403).json({ ok: false, message: "Only lecturers can access this endpoint" });
    }
    const nidn = await getLecturerNidn(req.user.id);
    if (!nidn) {
      return res.status(400).json({ ok: false, message: "Data dosen tidak valid" });
    }
    return res.json({ ok: true, data: await service.getDashboard(nidn) });
  } catch (err) {
    next(err);
  }
};
