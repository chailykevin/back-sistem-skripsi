const { getLecturerNidn } = require("../utils/identity");
const { getLecturerWork } = require("../services/lecturerDashboard.service");

exports.getPendingActions = async (req, res, next) => {
  try {
    if (!req.user.hasRole("LECTURER")) {
      return res
        .status(403)
        .json({ ok: false, message: "Only lecturers can access this endpoint" });
    }

    const nidn = await getLecturerNidn(req.user.id);
    if (!nidn) {
      return res
        .status(400)
        .json({ ok: false, message: "Data dosen tidak valid" });
    }

    const { pending, tasks, sidang } = await getLecturerWork(nidn);
    const first = sidang.find((s) => s.action);
    const nextSidang = first ? { nama: first.nama, action: first.action, href: first.href } : null;
    return res.json({
      ok: true,
      data: { ...pending, next: tasks[0] ?? null, nextSidang },
    });
  } catch (err) {
    next(err);
  }
};
