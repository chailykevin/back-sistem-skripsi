const db = require("../db");
const { JENIS } = require("../services/sidangScope.service");
const { countIssuedSk, formatNomorSk } = require("../services/skNumber.service");

const JENIS_SK = [JENIS.SKRIPSI, JENIS.SEMINAR_BISNIS_DIGITAL];

function requireAdmin(req, res) {
  if (req.user.hasRole("ADMIN")) return true;
  res.status(403).json({ ok: false, message: "Hanya admin yang dapat mengatur nomor awal SK" });
  return false;
}

function toInt(value) {
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}

function currentYearMonth(now = new Date()) {
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

const ISSUED_MESSAGE =
  "Sistem sudah menerbitkan SK pada bulan ini untuk program studi dan jenis ini, sehingga nomor awalnya tidak dapat diubah lagi.";

async function listProgramStudi(queryable) {
  const [rows] = await queryable.query(
    `SELECT ps.id, ps.nama, ps.kode, f.kode AS fakultas_kode
     FROM program_studi ps
     LEFT JOIN fakultas f ON f.id = ps.fakultas_id
     ORDER BY ps.nama ASC`,
  );
  return rows;
}

exports.list = async (req, res, next) => {
  try {
    if (!requireAdmin(req, res)) return;
    const programStudi = await listProgramStudi(db);
    const prodiById = new Map(programStudi.map((p) => [Number(p.id), p]));
    const [rows] = await db.query(
      `SELECT id, program_studi_id, tahun, bulan, jenis_sk, nomor_awal, updated_at
       FROM sk_nomor_awal
       ORDER BY tahun DESC, bulan DESC, program_studi_id ASC, jenis_sk ASC`,
    );
    const data = [];
    for (const r of rows) {
      const prodi = prodiById.get(Number(r.program_studi_id));
      const filter = {
        programStudiId: r.program_studi_id,
        jenisSk: r.jenis_sk,
        year: r.tahun,
        month: r.bulan,
      };
      const terbit = await countIssuedSk(db, filter);
      data.push({
        id: r.id,
        programStudiId: r.program_studi_id,
        programStudiNama: prodi?.nama ?? null,
        tahun: r.tahun,
        bulan: r.bulan,
        jenisSk: r.jenis_sk,
        nomorAwal: r.nomor_awal,
        terbit,
        nomorBerikutnya: formatNomorSk({
          seq: terbit + Number(r.nomor_awal),
          fakultasKode: prodi?.fakultas_kode ?? "-",
          prodiKode: prodi?.kode ?? "-",
          jenisSk: r.jenis_sk,
          year: r.tahun,
          month: r.bulan,
        }),
        updatedAt: r.updated_at,
      });
    }
    return res.json({
      ok: true,
      data: {
        programStudi: programStudi.map((p) => ({ id: p.id, nama: p.nama, kode: p.kode })),
        rows: data,
      },
    });
  } catch (err) {
    next(err);
  }
};

// Create or replace the starting number of one prodi/month/jenis. Refused once the system has
// issued an SK on that counter that month: changing it then could repeat or skip a number.
exports.upsert = async (req, res, next) => {
  if (!requireAdmin(req, res)) return;
  const body = req.body ?? {};
  const programStudiId = toInt(body.programStudiId);
  const tahun = toInt(body.tahun);
  const bulan = toInt(body.bulan);
  const nomorAwal = toInt(body.nomorAwal);
  const jenisSk = body.jenisSk ?? JENIS.SKRIPSI;

  if (!programStudiId || programStudiId <= 0) {
    return res.status(400).json({ ok: false, message: "Program studi wajib dipilih" });
  }
  if (!JENIS_SK.includes(jenisSk)) {
    return res.status(400).json({ ok: false, message: "Jenis SK tidak valid" });
  }
  if (!tahun || tahun < 2000 || tahun > 2100 || !bulan || bulan < 1 || bulan > 12) {
    return res.status(400).json({ ok: false, message: "Bulan dan tahun tidak valid" });
  }
  if (!nomorAwal || nomorAwal < 1 || nomorAwal > 999) {
    return res.status(400).json({ ok: false, message: "Nomor awal harus antara 1 dan 999" });
  }
  const now = currentYearMonth();
  if (tahun * 12 + bulan < now.year * 12 + now.month) {
    return res
      .status(400)
      .json({ ok: false, message: "Nomor awal hanya dapat diatur untuk bulan ini atau bulan berikutnya" });
  }

  const conn = await db.getConnection();
  let txStarted = false;
  try {
    await conn.beginTransaction();
    txStarted = true;

    // Same lock nextNomorSk takes, so no SK can be numbered while the start changes.
    const [[prodi]] = await conn.query(
      `SELECT id, kode FROM program_studi WHERE id = ? FOR UPDATE`,
      [programStudiId],
    );
    if (!prodi) {
      await conn.rollback();
      txStarted = false;
      return res.status(404).json({ ok: false, message: "Program studi tidak ditemukan" });
    }
    if (jenisSk === JENIS.SEMINAR_BISNIS_DIGITAL && prodi.kode !== "BD") {
      await conn.rollback();
      txStarted = false;
      return res
        .status(400)
        .json({ ok: false, message: "SK Seminar Bisnis Digital hanya untuk program studi Bisnis Digital" });
    }
    const terbit = await countIssuedSk(conn, {
      programStudiId,
      jenisSk,
      year: tahun,
      month: bulan,
      lock: true,
    });
    if (terbit > 0) {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({ ok: false, message: ISSUED_MESSAGE });
    }

    await conn.query(
      `INSERT INTO sk_nomor_awal (program_studi_id, tahun, bulan, jenis_sk, nomor_awal, updated_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE nomor_awal = VALUES(nomor_awal), updated_by_user_id = VALUES(updated_by_user_id)`,
      [programStudiId, tahun, bulan, jenisSk, nomorAwal, req.user.id],
    );

    await conn.commit();
    txStarted = false;
    return res.json({ ok: true, message: "Nomor awal SK disimpan" });
  } catch (err) {
    try {
      if (txStarted) await conn.rollback();
    } catch (_) {}
    next(err);
  } finally {
    conn.release();
  }
};

exports.remove = async (req, res, next) => {
  if (!requireAdmin(req, res)) return;
  const id = toInt(req.params.id);
  if (!id || id <= 0) {
    return res.status(400).json({ ok: false, message: "ID tidak valid" });
  }

  const conn = await db.getConnection();
  let txStarted = false;
  try {
    const [[row]] = await conn.query(
      `SELECT program_studi_id, tahun, bulan, jenis_sk FROM sk_nomor_awal WHERE id = ? LIMIT 1`,
      [id],
    );
    if (!row) {
      return res.status(404).json({ ok: false, message: "Nomor awal SK tidak ditemukan" });
    }

    await conn.beginTransaction();
    txStarted = true;
    await conn.query(`SELECT id FROM program_studi WHERE id = ? FOR UPDATE`, [
      row.program_studi_id,
    ]);
    const terbit = await countIssuedSk(conn, {
      programStudiId: row.program_studi_id,
      jenisSk: row.jenis_sk,
      year: row.tahun,
      month: row.bulan,
      lock: true,
    });
    if (terbit > 0) {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({ ok: false, message: ISSUED_MESSAGE });
    }
    await conn.query(`DELETE FROM sk_nomor_awal WHERE id = ?`, [id]);

    await conn.commit();
    txStarted = false;
    return res.json({ ok: true, message: "Nomor awal SK dihapus" });
  } catch (err) {
    try {
      if (txStarted) await conn.rollback();
    } catch (_) {}
    next(err);
  } finally {
    conn.release();
  }
};
