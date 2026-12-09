const db = require("../db");
const { isKaprodiOfProgramStudi } = require("../utils/identity");
const akhiriSkripsi = require("../services/akhiriSkripsi.service");

const CATATAN_MAX = 2000;
const NOT_FOUND = { ok: false, message: "Outline tidak ditemukan." };

function parseOutlineId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// Only the Kaprodi of the student's prodi; anyone else gets 404, like the outline reads.
async function loadForKaprodi(req, res) {
  if (!req.user.hasRole("KAPRODI")) {
    res.status(403).json({ ok: false, message: "Hanya Kaprodi yang dapat mengakhiri skripsi." });
    return null;
  }
  const outlineId = parseOutlineId(req.params.id);
  if (!outlineId) {
    res.status(400).json({ ok: false, message: "ID outline tidak valid." });
    return null;
  }
  const [[outline]] = await db.query(`SELECT id, program_studi_id FROM outline WHERE id = ?`, [outlineId]);
  if (!outline || !(await isKaprodiOfProgramStudi(req.user.id, outline.program_studi_id))) {
    res.status(404).json(NOT_FOUND);
    return null;
  }
  return outlineId;
}

exports.getPreview = async (req, res, next) => {
  try {
    const outlineId = await loadForKaprodi(req, res);
    if (!outlineId) return;
    const preview = await akhiriSkripsi.getPreview(outlineId);
    if (!preview) return res.status(404).json(NOT_FOUND);
    return res.json({ ok: true, data: preview });
  } catch (err) {
    next(err);
  }
};

exports.end = async (req, res, next) => {
  let outlineId;
  try {
    outlineId = await loadForKaprodi(req, res);
    if (!outlineId) return;
  } catch (err) {
    return next(err);
  }

  const { alasan } = req.body ?? {};
  const catatan = typeof req.body?.catatan === "string" ? req.body.catatan.trim() : "";
  if (!akhiriSkripsi.ALASAN.includes(alasan)) {
    return res.status(400).json({ ok: false, message: "Alasan tidak valid." });
  }
  if (!catatan) {
    return res.status(400).json({ ok: false, message: "Catatan wajib diisi." });
  }
  if (catatan.length > CATATAN_MAX) {
    return res
      .status(400)
      .json({ ok: false, message: `Catatan maksimal ${CATATAN_MAX} karakter.` });
  }

  const conn = await db.getConnection();
  let txStarted = false;
  try {
    await conn.beginTransaction();
    txStarted = true;
    const result = await akhiriSkripsi.endAttempt(conn, {
      outlineId,
      userId: req.user.id,
      alasan,
      catatan,
    });
    await conn.commit();
    txStarted = false;
    return res.status(201).json({ ok: true, data: result });
  } catch (err) {
    try {
      if (txStarted) await conn.rollback();
    } catch (_) {}
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ ok: false, message: "Skripsi ini sudah diakhiri." });
    }
    next(err);
  } finally {
    conn.release();
  }
};
