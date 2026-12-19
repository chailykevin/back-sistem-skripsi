const db = require("../db");
const { insertNotification } = require("../utils/notify");
const {
  getStudentNpm,
  getLecturerNidn,
  getStaffUsrId,
  getKaprodiProgramStudiIds,
  isKaprodiOfProgramStudi,
  getDekanFakultasIds,
} = require("../utils/identity");
const { assertSignatures, getStaffSignature } = require("../utils/signature");
const { formatTanggal } = require("../utils/dates");
const { assertDocumentFields } = require("../utils/documentFields");
const { JENIS } = require("../services/sidangScope.service");
const {
  assertExpectedNomorSk,
  nextNomorSk,
  parseExpectedNomorSk,
  previewNomorSk,
} = require("../services/skNumber.service");
const { assertAttemptActive } = require("../services/akhiriSkripsi.service");
const {
  attachSidangSystemFiles,
} = require("../services/pengajuanSidangSystemFiles.service");
const {
  generateSuratKeputusanSkripsiFTI,
} = require("../services/generateSuratKeputusanSkripsiFTI.js");
const {
  completedKartuFingerprint,
  prepareCompletedKartuWithIssuedSk,
  storeFinalKartu,
} = require("./skripsiConsultation.controller");
const { lockProgramStudi } = require("../utils/locks");

// Seminar Bisnis Digital → Skripsi bridge (pengajuan_sk_skripsi_lanjutan):
// WAITING_KAPRODI → (Kaprodi forwards) → WAITING_SEKRETARIAT → (Sekretariat issues SK Skripsi) → COMPLETED.
// Neither step can reject or send back.

const VALID_STATUSES = ["WAITING_KAPRODI", "WAITING_SEKRETARIAT", "COMPLETED"];

const LIST_SELECT = `
  SELECT
    l.id, l.skripsi_id, l.status, l.judul_seminar, l.judul_skripsi, l.nomor_surat,
    l.forwarded_at, l.completed_at, l.created_at,
    (l.formulir_perubahan_judul_file_content IS NOT NULL) AS has_formulir_perubahan_judul,
    sk.npm, m.nama AS nama_mahasiswa, sk.program_studi_id, ps.nama AS program_studi_nama,
    psk.submission_period_id,
    d1.nama AS pembimbing1_nama, d2.nama AS pembimbing2_nama,
    sd.hasil_sidang AS hasil_seminar, shp.rata AS rata_seminar, shp.grade AS grade_seminar,
    pk.created_at AS diakhiri_at, pk.alasan AS diakhiri_alasan
  FROM pengajuan_sk_skripsi_lanjutan l
  JOIN skripsi sk ON sk.id = l.skripsi_id
  LEFT JOIN pengajuan_sk_penelitian psk ON psk.outline_id = sk.outline_id
  JOIN mahasiswa m ON m.npm = sk.npm
  JOIN program_studi ps ON ps.id = sk.program_studi_id
  JOIN sidang sd ON sd.id = l.seminar_sidang_id
  LEFT JOIN sidang_hasil_penilaian shp ON shp.sidang_id = sd.id
  LEFT JOIN dosen d1 ON d1.nidn = sk.pembimbing1_nidn
  LEFT JOIN dosen d2 ON d2.nidn = sk.pembimbing2_nidn
  LEFT JOIN pengakhiran_skripsi pk ON pk.outline_id = sk.outline_id`;

function parseStatus(raw) {
  if (raw === undefined || raw === "") return null;
  return VALID_STATUSES.includes(raw) ? raw : undefined;
}

function parseSkripsiId(req) {
  const id = Number(req.params.skripsiId);
  return Number.isFinite(id) && id > 0 ? id : null;
}

async function getKaprodiUserProdiIds(userId) {
  const staffUsrId = await getStaffUsrId(userId);
  return staffUsrId ? getKaprodiProgramStudiIds(staffUsrId) : [];
}

// Owner student, the Kaprodi of the prodi, Sekretariat; for the SK file also the Dekan and both pembimbing.
async function canRead(req, row, { includeSkReaders = false } = {}) {
  if (req.user.hasRole("SEKRETARIAT")) return true;
  if (req.user.hasRole("STUDENT")) {
    return (await getStudentNpm(req.user.id)) === row.npm;
  }
  if (
    req.user.hasRole("KAPRODI") &&
    (await isKaprodiOfProgramStudi(req.user.id, row.program_studi_id))
  ) {
    return true;
  }
  if (!includeSkReaders) return false;
  if (req.user.hasRole("DEKAN")) return true;
  const nidn = await getLecturerNidn(req.user.id);
  return (
    !!nidn && (nidn === row.pembimbing1_nidn || nidn === row.pembimbing2_nidn)
  );
}

// GET /kaprodi/sk-skripsi-lanjutan?status=
exports.listForKaprodi = async (req, res, next) => {
  try {
    if (!req.user.hasRole("KAPRODI")) {
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }
    const status = parseStatus(req.query?.status);
    if (status === undefined) {
      return res.status(400).json({
        ok: false,
        message: `status harus salah satu dari: ${VALID_STATUSES.join(", ")}`,
      });
    }
    const prodiIds = await getKaprodiUserProdiIds(req.user.id);
    if (!prodiIds.length) {
      return res.status(403).json({
        ok: false,
        message: "Anda tidak terdaftar sebagai Kaprodi program studi mana pun",
      });
    }
    const [rows] = await db.query(
      `${LIST_SELECT}
       WHERE sk.program_studi_id IN (?) ${status ? "AND l.status = ?" : ""}
       ORDER BY l.created_at DESC`,
      status ? [prodiIds, status] : [prodiIds],
    );
    return res.json({ ok: true, data: rows });
  } catch (err) {
    next(err);
  }
};

// GET /sekretariat/sk-skripsi-lanjutan?status=
exports.listForSekretariat = async (req, res, next) => {
  try {
    if (!req.user.hasRole("SEKRETARIAT")) {
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }
    const status = parseStatus(req.query?.status);
    if (status === undefined) {
      return res.status(400).json({
        ok: false,
        message: `status harus salah satu dari: ${VALID_STATUSES.join(", ")}`,
      });
    }
    // Requests still with Kaprodi are not Sekretariat's to act on.
    const [rows] = await db.query(
      `${LIST_SELECT}
       WHERE ${status ? "l.status = ?" : "l.status <> 'WAITING_KAPRODI'"}
       ORDER BY COALESCE(l.forwarded_at, l.created_at) DESC`,
      status ? [status] : [],
    );
    return res.json({ ok: true, data: rows });
  } catch (err) {
    next(err);
  }
};

// GET /sk-skripsi-lanjutan/:skripsiId — read-only detail. The Halaman Pengesahan Seminar and the final
// revisi file are downloaded through the revisi endpoints.
exports.getDetail = async (req, res, next) => {
  try {
    const skripsiId = parseSkripsiId(req);
    if (!skripsiId) {
      return res.status(400).json({ ok: false, message: "Invalid skripsiId" });
    }
    const [[row]] = await db.query(
      `${LIST_SELECT}
       WHERE l.skripsi_id = ? LIMIT 1`,
      [skripsiId],
    );
    if (!row) {
      return res
        .status(404)
        .json({ ok: false, message: "Pengajuan SK Penulisan Skripsi tidak ditemukan" });
    }
    if (!(await canRead(req, row))) {
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }
    const [[halaman]] = await db.query(
      `SELECT rf.id FROM revisi_pasca_sidang rps
       JOIN revisi_pasca_sidang_files rf
         ON rf.revisi_id = rps.id AND rf.file_type = 'HALAMAN_PENGESAHAN_SEMINAR_BD'
       JOIN pengajuan_sk_skripsi_lanjutan l ON l.seminar_sidang_id = rps.sidang_id
       WHERE l.skripsi_id = ? LIMIT 1`,
      [skripsiId],
    );
    // The number "Terbitkan SK" would print now, shown to Sekretariat and sent back as
    // expectedNomorSurat. Null when the prodi/fakultas codes are missing (issue refuses anyway).
    let nomorSuratPerkiraan = null;
    if (row.status === "WAITING_SEKRETARIAT" && req.user.hasRole("SEKRETARIAT")) {
      const [[kode]] = await db.query(
        `SELECT ps.kode AS ps_kode, f.kode AS f_kode
         FROM program_studi ps LEFT JOIN fakultas f ON f.id = ps.fakultas_id
         WHERE ps.id = ? LIMIT 1`,
        [row.program_studi_id],
      );
      if (kode?.ps_kode && kode?.f_kode) {
        nomorSuratPerkiraan = await previewNomorSk(db, {
          programStudiId: row.program_studi_id,
          jenisSk: JENIS.SKRIPSI,
          fakultasKode: kode.f_kode,
          prodiKode: kode.ps_kode,
        });
      }
    }
    // Students never receive scores, here as anywhere else.
    const { rata_seminar, grade_seminar, ...studentRow } = row;
    return res.json({
      ok: true,
      data: {
        ...(req.user.hasRole("STUDENT") ? studentRow : row),
        judul_berubah: row.judul_skripsi !== row.judul_seminar,
        has_formulir_perubahan_judul: !!row.has_formulir_perubahan_judul,
        has_halaman_pengesahan_seminar: !!halaman,
        has_sk_skripsi: row.status === "COMPLETED",
        nomor_surat_perkiraan: nomorSuratPerkiraan,
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /sk-skripsi-lanjutan/:skripsiId/forward — Kaprodi's only action.
exports.forward = async (req, res, next) => {
  let conn = null;
  let txStarted = false;
  try {
    if (!req.user.hasRole("KAPRODI")) {
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }
    const skripsiId = parseSkripsiId(req);
    if (!skripsiId) {
      return res.status(400).json({ ok: false, message: "Invalid skripsiId" });
    }
    const prodiIds = await getKaprodiUserProdiIds(req.user.id);

    conn = await db.getConnection();
    await conn.beginTransaction();
    txStarted = true;

    await assertAttemptActive(conn, { skripsiId });

    const [[row]] = await conn.query(
      `SELECT l.id, l.status, sk.program_studi_id, sk.npm, m.nama AS nama_mahasiswa
       FROM pengajuan_sk_skripsi_lanjutan l
       JOIN skripsi sk ON sk.id = l.skripsi_id
       JOIN mahasiswa m ON m.npm = sk.npm
       WHERE l.skripsi_id = ? LIMIT 1 FOR UPDATE`,
      [skripsiId],
    );
    if (!row) {
      await conn.rollback();
      txStarted = false;
      return res
        .status(404)
        .json({ ok: false, message: "Pengajuan SK Penulisan Skripsi tidak ditemukan" });
    }
    if (!prodiIds.includes(Number(row.program_studi_id))) {
      await conn.rollback();
      txStarted = false;
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }
    if (row.status !== "WAITING_KAPRODI") {
      await conn.rollback();
      txStarted = false;
      return res
        .status(409)
        .json({ ok: false, message: "Pengajuan ini sudah diteruskan" });
    }

    await conn.query(
      `UPDATE pengajuan_sk_skripsi_lanjutan
       SET status = 'WAITING_SEKRETARIAT', forwarded_by_user_id = ?, forwarded_at = NOW()
       WHERE id = ?`,
      [req.user.id, row.id],
    );

    const [sekRows] = await conn.query(
      `SELECT u.id FROM users u
       JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1
       JOIN roles r ON r.id = ur.role_id
       WHERE r.code = 'SEKRETARIAT' AND u.is_active = 1`,
    );
    for (const sek of sekRows) {
      await insertNotification(
        conn,
        sek.id,
        "SK_SKRIPSI_LANJUTAN_WAITING_SEKRETARIAT",
        `Kaprodi meneruskan permohonan SK Penulisan Skripsi mahasiswa ${row.nama_mahasiswa}.`,
        `/sekretariat/sk-skripsi-lanjutan/${skripsiId}`,
      );
    }
    const [[studentRow]] = await conn.query(
      `SELECT id FROM users WHERE npm = ? AND is_active = 1 LIMIT 1`,
      [row.npm],
    );
    if (studentRow) {
      await insertNotification(
        conn,
        studentRow.id,
        "SK_SKRIPSI_LANJUTAN_FORWARDED",
        "Kaprodi telah meneruskan permohonan SK Penulisan Skripsi Anda ke Sekretariat.",
        "/student/skripsi-consultations",
      );
    }

    await conn.commit();
    txStarted = false;
    return res.json({ ok: true, message: "Diteruskan ke Sekretariat" });
  } catch (err) {
    try {
      if (txStarted) await conn.rollback();
    } catch (_) {}
    next(err);
  } finally {
    conn?.release();
  }
};

// Everything the SK prints and every reason to refuse it; read before rendering and again under the locks.
async function loadIssueInputs(queryable, skripsiId) {
  const [[row]] = await queryable.query(
    `SELECT l.id, l.status, l.judul_seminar, l.judul_skripsi,
            (l.formulir_perubahan_judul_file_content IS NOT NULL) AS has_formulir,
            sk.npm, sk.program_studi_id, sk.outline_id,
            m.nama AS nama_mahasiswa,
            ps.nama AS program_studi_nama, ps.kode AS ps_kode,
            f.kode AS f_kode, f.dekan_staff_usr_id, ds.nama AS dekan_nama,
            d1.nama AS pembimbing1_nama, d2.nama AS pembimbing2_nama
     FROM pengajuan_sk_skripsi_lanjutan l
     JOIN skripsi sk ON sk.id = l.skripsi_id
     JOIN mahasiswa m ON m.npm = sk.npm
     JOIN program_studi ps ON ps.id = sk.program_studi_id
     LEFT JOIN fakultas f ON f.id = ps.fakultas_id
     LEFT JOIN staf ds ON ds.usr_id = f.dekan_staff_usr_id
     LEFT JOIN dosen d1 ON d1.nidn = sk.pembimbing1_nidn
     LEFT JOIN dosen d2 ON d2.nidn = sk.pembimbing2_nidn
     WHERE l.skripsi_id = ? LIMIT 1`,
    [skripsiId],
  );
  return row ?? null;
}

// { status, message } when the SK can't be issued, else null.
function issueBlock(row) {
  if (!row) {
    return { status: 404, message: "Pengajuan SK Penulisan Skripsi tidak ditemukan" };
  }
  if (row.status !== "WAITING_SEKRETARIAT") {
    return {
      status: 409,
      message:
        row.status === "COMPLETED"
          ? "SK Penulisan Skripsi sudah diterbitkan"
          : "Pengajuan belum diteruskan oleh Kaprodi",
    };
  }
  // A changed title is only official with the signed Formulir Perubahan Judul (made at the end of
  // the Seminar revisi); without it nothing is generated.
  if (row.judul_skripsi != null && row.judul_skripsi !== row.judul_seminar && !row.has_formulir) {
    return {
      status: 409,
      message:
        "Formulir Perubahan Judul belum tersedia, sehingga SK Penulisan Skripsi belum dapat diterbitkan.",
    };
  }
  if (!row.f_kode || !row.dekan_staff_usr_id) {
    return { status: 400, message: "Dekan belum dikonfigurasi untuk fakultas ini" };
  }
  return null;
}

function issueFingerprint(row) {
  return JSON.stringify([
    row.judul_seminar, row.judul_skripsi, row.npm, row.program_studi_id, row.nama_mahasiswa,
    row.program_studi_nama, row.ps_kode, row.f_kode, row.dekan_staff_usr_id, row.dekan_nama,
    row.pembimbing1_nama, row.pembimbing2_nama,
  ]);
}

// POST /sk-skripsi-lanjutan/:skripsiId/issue — Sekretariat issues the SK Skripsi (Skep-Skripsi series).
// Bab 4 and the new title already took effect when the Seminar revisi completed (finishSeminarPhase);
// the SK only unblocks Pengajuan Sidang Skripsi, so it is attached to a Skripsi draft if Bab 5 made one.
exports.issue = async (req, res, next) => {
  let conn = null;
  let txStarted = false;
  try {
    if (!req.user.hasRole("SEKRETARIAT")) {
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }
    const skripsiId = parseSkripsiId(req);
    if (!skripsiId) {
      return res.status(400).json({ ok: false, message: "Invalid skripsiId" });
    }
    const expected = parseExpectedNomorSk(req.body?.expectedNomorSurat);
    if (expected.error) {
      return res.status(400).json({ ok: false, message: expected.error });
    }

    // Every document is rendered with the pool before any lock is taken: the SK with the previewed
    // number, and a finished Kartu Penulisan Skripsi again with this SK. The transaction then takes the
    // real number under the prodi lock and refuses if it differs, or if anything printed changed.
    const row = await loadIssueInputs(db, skripsiId);
    const block = issueBlock(row);
    if (block) {
      return res.status(block.status).json({ ok: false, message: block.message });
    }
    const dekanSignature = await getStaffSignature(db, row.dekan_staff_usr_id);
    assertSignatures([
      { role: "Dekan", nama: row.dekan_nama, signatureImage: dekanSignature },
    ]);
    const judul = row.judul_skripsi ?? row.judul_seminar;
    assertDocumentFields("SK Penunjukan Pembimbing", [
      { label: "Nama mahasiswa", value: row.nama_mahasiswa },
      { label: "NPM", value: row.npm },
      { label: "Program studi", value: row.program_studi_nama },
      { label: "Kode program studi", value: row.ps_kode },
      { label: "Judul skripsi", value: judul },
      { label: "Nama pembimbing 1", value: row.pembimbing1_nama },
      { label: "Nama pembimbing 2", value: row.pembimbing2_nama },
      { label: "Nama Dekan", value: row.dekan_nama },
    ]);

    const now = new Date();
    const numberInput = {
      programStudiId: row.program_studi_id,
      jenisSk: JENIS.SKRIPSI,
      fakultasKode: row.f_kode,
      prodiKode: row.ps_kode,
      date: now,
    };
    const nomorSurat = await previewNomorSk(db, numberInput);
    assertExpectedNomorSk(expected.value, nomorSurat);
    const skBuffer = await generateSuratKeputusanSkripsiFTI({
      nomorSurat,
      programStudi: row.program_studi_nama,
      mahasiswa: { nama: row.nama_mahasiswa, npm: row.npm },
      pembimbing: { pertama: row.pembimbing1_nama, kedua: row.pembimbing2_nama },
      judulSkripsi: judul,
      tanggal: formatTanggal(now),
      dekan: { nama: row.dekan_nama ?? "", signatureBase64: dekanSignature },
    });
    // Bab 5 may already be accepted (Bab 4–5 run in parallel with this SK): its card was printed with
    // the SK Penulisan Skripsi number/date blank, so it is printed again with them.
    const kartu = await prepareCompletedKartuWithIssuedSk(db, skripsiId, {
      nomorSurat,
      issuedAt: now,
    });

    conn = await db.getConnection();
    await conn.beginTransaction();
    txStarted = true;

    // The lock order of every write on the attempt: outline first (assertAttemptActive), then the prodi
    // for the number. A Bab 4–5 upload or review of this student locks outline → kartu → skripsi, so
    // locking the skripsi or the kartu before the outline here deadlocked with it. By id (from the read
    // above): a join locking only the outline would fix the snapshot before the wait, and the checks
    // below would miss a Bab 5 acceptance this request waited for (see assertAttemptActive).
    await conn.query(`SELECT id FROM outline WHERE id = ? FOR UPDATE`, [row.outline_id]);
    await lockProgramStudi(conn, row.program_studi_id);
    await conn.query(
      `SELECT id FROM pengajuan_sk_skripsi_lanjutan WHERE id = ? FOR UPDATE`,
      [row.id],
    );
    const current = await loadIssueInputs(conn, skripsiId);
    const blockNow = issueBlock(current);
    if (blockNow) {
      await conn.rollback();
      txStarted = false;
      return res.status(blockNow.status).json({ ok: false, message: blockNow.message });
    }
    const kartuNow = await completedKartuFingerprint(conn, skripsiId);
    if (
      issueFingerprint(current) !== issueFingerprint(row) ||
      kartuNow !== (kartu?.fingerprint ?? null)
    ) {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({
        ok: false,
        message: "Data SK berubah saat sedang diproses. Silakan muat ulang dan coba lagi.",
      });
    }

    const nomorNow = await nextNomorSk(conn, numberInput);
    if (nomorNow !== nomorSurat) {
      throw Object.assign(
        new Error(
          `Nomor SK berubah dari ${nomorSurat} menjadi ${nomorNow} karena ada SK lain yang diterbitkan lebih dulu. Periksa nomor baru, lalu terbitkan lagi.`,
        ),
        { statusCode: 409 },
      );
    }

    await conn.query(
      `UPDATE pengajuan_sk_skripsi_lanjutan
       SET status = 'COMPLETED', nomor_surat = ?, judul_skripsi = ?,
           file_name = ?, mime_type = 'application/pdf', file_content = ?,
           issued_by_user_id = ?, completed_at = ?
       WHERE id = ?`,
      [
        nomorSurat,
        judul,
        `${row.npm} - ${row.nama_mahasiswa} - SK Penunjukan Pembimbing.pdf`,
        Buffer.from(skBuffer).toString("base64"),
        req.user.id,
        now,
        row.id,
      ],
    );

    // Before the Sidang Skripsi draft picks the kartu up below.
    if (kartu) {
      await storeFinalKartu(conn, kartu.kartuId, kartu.rendered, req.user.id);
    }

    const [[skripsiDraft]] = await conn.query(
      `SELECT id FROM pengajuan_sidang
       WHERE skripsi_id = ? AND jenis = 'SKRIPSI' AND status = 'DRAFT'
       ORDER BY id DESC LIMIT 1`,
      [skripsiId],
    );
    if (skripsiDraft) {
      await attachSidangSystemFiles(conn, skripsiDraft.id, skripsiId);
    }

    const [[studentRow]] = await conn.query(
      `SELECT id FROM users WHERE npm = ? AND is_active = 1 LIMIT 1`,
      [row.npm],
    );
    if (studentRow) {
      await insertNotification(
        conn,
        studentRow.id,
        "SK_SKRIPSI_LANJUTAN_ISSUED",
        "SK Penulisan Skripsi Anda telah terbit.",
        "/student/pengajuan-sidang",
      );
    }

    await conn.commit();
    txStarted = false;
    return res.json({
      ok: true,
      message: "SK Penulisan Skripsi diterbitkan",
      data: { nomorSurat, judul },
    });
  } catch (err) {
    try {
      if (txStarted) await conn.rollback();
    } catch (_) {}
    next(err);
  } finally {
    conn?.release();
  }
};

// GET /sk-skripsi-lanjutan/:skripsiId/formulir-perubahan-judul — owner, both pembimbing, the Seminar
// penguji, Kaprodi of the prodi, Sekretariat, Dekan of the fakultas.
exports.getFormulirPerubahanJudul = async (req, res, next) => {
  try {
    const skripsiId = parseSkripsiId(req);
    if (!skripsiId) {
      return res.status(400).json({ ok: false, message: "Invalid skripsiId" });
    }
    const [[row]] = await db.query(
      `SELECT l.formulir_perubahan_judul_file_name AS file_name,
              l.formulir_perubahan_judul_mime_type AS mime_type,
              l.formulir_perubahan_judul_file_content AS file_content,
              sk.npm, sk.program_studi_id, sk.pembimbing1_nidn, sk.pembimbing2_nidn,
              psk_k.penguji1_nidn, ps.fakultas_id
       FROM pengajuan_sk_skripsi_lanjutan l
       JOIN skripsi sk ON sk.id = l.skripsi_id
       JOIN program_studi ps ON ps.id = sk.program_studi_id
       JOIN sidang sd ON sd.id = l.seminar_sidang_id
       LEFT JOIN pengajuan_sidang_kaprodi psk_k ON psk_k.pengajuan_sidang_id = sd.pengajuan_sidang_id
       WHERE l.skripsi_id = ? LIMIT 1`,
      [skripsiId],
    );
    if (!row) {
      return res
        .status(404)
        .json({ ok: false, message: "Pengajuan SK Penulisan Skripsi tidak ditemukan" });
    }
    let allowed = await canRead(req, row);
    if (!allowed && req.user.hasRole("DEKAN")) {
      allowed = (await getDekanFakultasIds(req.user.id)).includes(Number(row.fakultas_id));
    }
    if (!allowed) {
      const nidn = await getLecturerNidn(req.user.id);
      allowed =
        !!nidn &&
        [row.pembimbing1_nidn, row.pembimbing2_nidn, row.penguji1_nidn].includes(nidn);
    }
    if (!allowed) {
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }
    if (!row.file_content) {
      return res
        .status(404)
        .json({ ok: false, message: "Formulir Perubahan Judul tidak tersedia" });
    }
    return res.json({
      ok: true,
      data: {
        file_name: row.file_name,
        mime_type: row.mime_type ?? "application/pdf",
        file_content: row.file_content,
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /sk-skripsi-lanjutan/:skripsiId/file — the issued SK Skripsi.
exports.getFile = async (req, res, next) => {
  try {
    const skripsiId = parseSkripsiId(req);
    if (!skripsiId) {
      return res.status(400).json({ ok: false, message: "Invalid skripsiId" });
    }
    const [[row]] = await db.query(
      `SELECT l.file_name, l.mime_type, l.file_content,
              sk.npm, sk.program_studi_id, sk.pembimbing1_nidn, sk.pembimbing2_nidn
       FROM pengajuan_sk_skripsi_lanjutan l
       JOIN skripsi sk ON sk.id = l.skripsi_id
       WHERE l.skripsi_id = ? LIMIT 1`,
      [skripsiId],
    );
    if (!row) {
      return res
        .status(404)
        .json({ ok: false, message: "Pengajuan SK Penulisan Skripsi tidak ditemukan" });
    }
    if (!(await canRead(req, row, { includeSkReaders: true }))) {
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }
    if (!row.file_content) {
      return res
        .status(404)
        .json({ ok: false, message: "SK Penulisan Skripsi belum diterbitkan" });
    }
    return res.json({
      ok: true,
      data: {
        file_name: row.file_name,
        mime_type: row.mime_type,
        file_content: row.file_content,
      },
    });
  } catch (err) {
    next(err);
  }
};
