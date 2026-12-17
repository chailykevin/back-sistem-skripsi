const crypto = require("crypto");
const db = require("../db");
const { insertNotification } = require("../utils/notify");
const {
  generateSuratKeputusanSkripsiFTI,
} = require("../services/generateSuratKeputusanSkripsiFTI.js");
const {
  generateSuratKeputusanSeminarBisnisDigitalFTI,
} = require("../services/generateSuratKeputusanSeminarBisnisDigitalFTI.js");
const {
  generatePernyataanPenyelesaianSkripsiFTI,
} = require("../services/generatePernyataanPenyelesaianSkripsiFTI.js");
const { JENIS } = require("../services/sidangScope.service");
const {
  assertExpectedNomorSk,
  nextNomorSk,
  parseExpectedNomorSk,
  previewNomorSk,
} = require("../services/skNumber.service");
const {
  generateSuratKeteranganFTI,
} = require("../services/generateSuratKeteranganFTI.js");
const {
  getSuratPengantarPenelitianData,
  generateSuratPengantarPenelitianFTI,
} = require("../services/generateSuratPengantarPenelitianFTI.js");
const {
  skPenulisanName,
  getSkPenulisanNameForOutline,
  buildStudentFileName,
  generateHalamanPersetujuanFile,
  halamanPersetujuanFingerprint,
} = require("../services/skPenulisan.service");
const { isSeminarStudent } = require("../services/topikSeminar.service");
const {
  getDekanFakultasIds,
  getStudentNpm,
  getStaffUsrId,
  getKaprodiProgramStudiIds,
  isKaprodiOfProgramStudi,
} = require("../utils/identity");
const { mahasiswaAccountActive, signatureReader } = require("../utils/signature");
const { formatTanggal } = require("../utils/dates");
const {
  NO_PROBLEMS,
  activeMahasiswaCheck,
  assertDocumentChecks,
  earlyWarnings,
  fieldsCheck,
  setupCheck,
  signaturesCheck,
} = require("../utils/documentChecks");
const { mimeFromFileName } = require("../utils/mime");
const { UPLOAD_RULES, validateUpload } = require("../utils/upload");
const { getSkSubmissionPeriod } = require("../services/outlineSubmissionPeriod.service");
const { assertAttemptActive, assertNotEnded, isAttemptEnded } = require("../services/akhiriSkripsi.service");
const { lockProgramStudi } = require("../utils/locks");

const MIME_PDF = "application/pdf";

const digest = (value) =>
  value == null ? null : crypto.createHash("sha1").update(String(value)).digest("hex");

// Everything the SK documents print, with the blocking checks (signatures, empty fields). Run with the
// pool before the transaction (to render) and again with the connection inside it (to fingerprint), so
// both refuse for the same reasons. With a presenceOnly reader (the early warning on GET) nothing is
// refused; the same checks are only returned, as `checks`.
async function loadSkInputs(queryable, outlineId, jenisSk, reader = signatureReader(queryable)) {
  const checks = [];
  const addChecks = (...added) => {
    if (!reader.presenceOnly) assertDocumentChecks(added);
    checks.push(...added);
  };
  const isSeminar = jenisSk === JENIS.SEMINAR_BISNIS_DIGITAL;
  const [[kartu]] = await queryable.query(
    `SELECT o.npm, o.judul AS judul_skripsi, o.program_studi_id,
            o.pembimbing1_nidn, o.pembimbing2_nidn,
            m.nama AS nama_mahasiswa,
            ps.nama AS program_studi_nama,
            d1.nama AS pembimbing1_nama,
            d2.nama AS pembimbing2_nama
     FROM kartu_konsultasi_outline k
     JOIN outline o ON o.id = k.outline_id
     JOIN mahasiswa m ON m.npm = o.npm
     JOIN program_studi ps ON ps.id = o.program_studi_id
     LEFT JOIN dosen d1 ON d1.nidn = o.pembimbing1_nidn
     LEFT JOIN dosen d2 ON d2.nidn = o.pembimbing2_nidn
     WHERE k.outline_id = ?
     LIMIT 1`,
    [outlineId],
  );
  if (!kartu)
    throw Object.assign(new Error("Kartu konsultasi outline tidak ditemukan"), {
      statusCode: 400,
    });

  const [[pj]] = await queryable.query(
    `SELECT id, perlu_surat_pengantar, nama_perusahaan FROM pengajuan_disposisi_pembimbing WHERE outline_id = ? LIMIT 1`,
    [outlineId],
  );
  if (!pj)
    throw Object.assign(
      new Error("Pengajuan disposisi pembimbing tidak ditemukan"),
      { statusCode: 400 },
    );

  const [[ps]] = await queryable.query(
    `SELECT ps.kode AS ps_kode, ps.kaprodi_staff_usr_id, staf.nama AS nama_kaprodi,
            f.kode AS f_kode, f.dekan_staff_usr_id
     FROM program_studi ps
     LEFT JOIN fakultas f ON f.id = ps.fakultas_id
     LEFT JOIN staf ON staf.usr_id = ps.kaprodi_staff_usr_id
     WHERE ps.id = ?
     LIMIT 1`,
    [kartu.program_studi_id],
  );
  if (!ps)
    throw Object.assign(new Error("Program studi tidak ditemukan"), {
      statusCode: 400,
    });
  addChecks(
    setupCheck("Dekan belum dikonfigurasi untuk fakultas ini", [
      { label: "Kode fakultas", value: ps.f_kode },
      { label: "Dekan fakultas", value: ps.dekan_staff_usr_id },
    ]),
  );

  const [[dekan]] = await queryable.query(
    `SELECT s.nama AS nama_dekan FROM staf s WHERE s.usr_id = ? LIMIT 1`,
    [ps.dekan_staff_usr_id],
  );
  addChecks(
    setupCheck("Dekan belum dikonfigurasi", [
      { label: "Dekan fakultas", value: dekan ? ps.dekan_staff_usr_id : null },
    ]),
  );
  const dekanSignature = await reader.staff(ps.dekan_staff_usr_id);
  const kaprodiSignature = await reader.staff(ps.kaprodi_staff_usr_id);

  const [[mahasiswaUser]] = await queryable.query(
    `SELECT ${reader.column("signature_image")} AS signature_image
     FROM users WHERE npm = ? AND is_active = 1 LIMIT 1`,
    [kartu.npm],
  );
  const mahasiswaSignature = reader.fromColumn(mahasiswaUser?.signature_image);

  addChecks(
    activeMahasiswaCheck({
      npm: kartu.npm,
      nama: kartu.nama_mahasiswa,
      active: await mahasiswaAccountActive(queryable, kartu.npm),
    }),
    signaturesCheck([
      // Without a Dekan, the setup problem above already says it.
      ...(dekan
        ? [{ role: "Dekan", nama: dekan.nama_dekan, kind: "DEKAN", signatureImage: dekanSignature }]
        : []),
      { role: "Kaprodi", nama: ps.nama_kaprodi, kind: "KAPRODI", signatureImage: kaprodiSignature },
      {
        role: "Mahasiswa",
        nama: kartu.nama_mahasiswa,
        kind: "MAHASISWA",
        signatureImage: mahasiswaSignature,
      },
    ]),
  );

  const skDocumentName = isSeminar
    ? "SK Penunjukan Pembimbing Seminar Bisnis Digital"
    : "SK Penunjukan Pembimbing";
  addChecks(
    fieldsCheck(skDocumentName, [
      { label: "Nama mahasiswa", value: kartu.nama_mahasiswa },
      { label: "NPM", value: kartu.npm },
      { label: "Program studi", value: kartu.program_studi_nama },
      { label: "Kode program studi", value: ps.ps_kode },
      { label: "Judul", value: kartu.judul_skripsi },
      { label: "Nama pembimbing 1", value: kartu.pembimbing1_nama },
      { label: "Nama pembimbing 2", value: kartu.pembimbing2_nama },
      ...(dekan ? [{ label: "Nama Dekan", value: dekan.nama_dekan }] : []),
    ]),
    fieldsCheck("Surat Penyelesaian Skripsi", [
      { label: "Nama Kaprodi", value: ps.nama_kaprodi },
    ]),
  );

  let dataPengantar = null;
  if (pj.perlu_surat_pengantar) {
    addChecks(
      fieldsCheck("Surat Keterangan", [
        { label: "Nama perusahaan", value: pj.nama_perusahaan },
      ]),
    );
    dataPengantar = await getSuratPengantarPenelitianData(queryable, pj.id, {
      withSignature: !reader.presenceOnly,
    });
    if (!dataPengantar) {
      throw Object.assign(
        new Error("Data Surat Pengantar Penelitian tidak ditemukan"),
        { statusCode: 400 },
      );
    }
    addChecks(
      fieldsCheck("Surat Pengantar Penelitian", [
        { label: "Nomor surat pengantar", value: dataPengantar.nomorSurat },
        { label: "Nama perusahaan", value: dataPengantar.penerima.namaPerusahaan },
        { label: "Alamat perusahaan", value: dataPengantar.penerima.alamatPerusahaan },
        { label: "Judul skripsi", value: dataPengantar.mahasiswa.judulSkripsi },
        { label: "Nama Kaprodi", value: dataPengantar.ketuaProgramStudi.nama },
      ]),
    );
  }

  return {
    skDocumentName,
    kartu,
    pj,
    ps,
    dekan,
    dekanSignature,
    kaprodiSignature,
    mahasiswaSignature,
    dataPengantar,
    checks,
  };
}

// What VERIFY would refuse for right now, shown to Sekretariat before they click it.
function skEarlyWarnings(outlineId) {
  return earlyWarnings(async () => {
    const reader = signatureReader(db, { presenceOnly: true });
    const jenisSk = await jenisSkForOutline(db, outlineId);
    return (await loadSkInputs(db, outlineId, jenisSk, reader)).checks;
  });
}

// What the transaction compares with the inputs the documents were rendered from: any printed field,
// the codes behind the SK number, or a signature changing in between.
function skInputsFingerprint(inputs, jenisSk) {
  return JSON.stringify({
    jenisSk,
    kartu: inputs.kartu,
    pj: { id: inputs.pj.id, perlu: inputs.pj.perlu_surat_pengantar, nama: inputs.pj.nama_perusahaan },
    ps: inputs.ps,
    dekan: inputs.dekan,
    signatures: [inputs.dekanSignature, inputs.kaprodiSignature, inputs.mahasiswaSignature].map(digest),
    pengantar: digest(JSON.stringify(inputs.dataPengantar)),
  });
}

// Renders every document VERIFY stores. `now` is also the SK's completed_at, so the month printed in
// the number and the row it is counted by come from the same clock; `nomorSurat` is the number the
// transaction must still get under the lock, or it refuses.
async function renderSkDocuments(inputs, { jenisSk, now, nomorSurat }) {
  const isSeminar = jenisSk === JENIS.SEMINAR_BISNIS_DIGITAL;
  const { skDocumentName, kartu, pj, ps, dekan, dekanSignature, kaprodiSignature, mahasiswaSignature } = inputs;
  const tanggal = formatTanggal(now);

  const penyelesaianBuffer = await generatePernyataanPenyelesaianSkripsiFTI({
    mahasiswa: {
      nama: kartu.nama_mahasiswa,
      npm: kartu.npm,
      alamat: "",
      noHp: "",
      judulSkripsi: kartu.judul_skripsi,
      signatureBase64: mahasiswaSignature,
    },
    ketuaProgramStudi: {
      nama: ps.nama_kaprodi ?? "",
      programStudi: kartu.program_studi_nama,
      signatureBase64: kaprodiSignature ?? null,
    },
  });

  let keteranganBuffer = null;
  let pengantarBuffer = null;
  if (inputs.dataPengantar) {
    keteranganBuffer = await generateSuratKeteranganFTI({
      mahasiswa: {
        nama: kartu.nama_mahasiswa,
        npm: kartu.npm,
        programStudi: kartu.program_studi_nama,
      },
      lokasi: pj.nama_perusahaan ?? "",
      judul: kartu.judul_skripsi,
    });
    pengantarBuffer = await generateSuratPengantarPenelitianFTI({
      ...inputs.dataPengantar,
      tanggalSurat: tanggal,
    });
  }

  const dataSuratKeputusan = {
    nomorSurat,
    programStudi: kartu.program_studi_nama,
    mahasiswa: { nama: kartu.nama_mahasiswa, npm: kartu.npm },
    pembimbing: { pertama: kartu.pembimbing1_nama, kedua: kartu.pembimbing2_nama },
    tanggal,
    dekan: { nama: dekan.nama_dekan, signatureBase64: dekanSignature },
  };
  const skBuffer = isSeminar
    ? await generateSuratKeputusanSeminarBisnisDigitalFTI({
        ...dataSuratKeputusan,
        judul: kartu.judul_skripsi,
      })
    : await generateSuratKeputusanSkripsiFTI({
        ...dataSuratKeputusan,
        judulSkripsi: kartu.judul_skripsi,
      });

  const files = [
    {
      fileType: "SK_PENUNJUKAN_PEMBIMBING",
      fileName: buildStudentFileName(kartu.npm, kartu.nama_mahasiswa, skDocumentName),
      buffer: skBuffer,
    },
    {
      fileType: "SURAT_PENYELESAIAN_SKRIPSI",
      fileName: buildStudentFileName(kartu.npm, kartu.nama_mahasiswa, "Surat Penyelesaian Skripsi"),
      buffer: penyelesaianBuffer,
    },
  ];
  if (keteranganBuffer) {
    files.push(
      {
        fileType: "SURAT_KETERANGAN",
        fileName: `Surat_Keterangan_${kartu.npm}.pdf`,
        buffer: keteranganBuffer,
      },
      {
        fileType: "SURAT_PENGANTAR_PENELITIAN",
        fileName: `Surat_Pengantar_Penelitian_${kartu.npm}.pdf`,
        buffer: pengantarBuffer,
      },
    );
  }
  return files;
}

// A BD student still in Seminar Bisnis Digital (per the SIMIKO KRS sync) gets the Seminar SK, and
// the skripsi record follows the Seminar flow until the SK Skripsi is issued.
async function jenisSkForOutline(queryable, outlineId) {
  const [[row]] = await queryable.query(
    `SELECT m.tahap_tugas_akhir
     FROM outline o
     JOIN mahasiswa m ON m.npm = o.npm
     WHERE o.id = ? LIMIT 1`,
    [outlineId],
  );
  return row?.tahap_tugas_akhir === JENIS.SEMINAR_BISNIS_DIGITAL
    ? JENIS.SEMINAR_BISNIS_DIGITAL
    : JENIS.SKRIPSI;
}

// The SK number VERIFY would print right now, or null when the prodi/fakultas codes are missing
// (VERIFY would refuse anyway).
async function previewNomorSkForOutline(queryable, outlineId) {
  const [[row]] = await queryable.query(
    `SELECT o.program_studi_id, ps.kode AS ps_kode, f.kode AS f_kode
     FROM outline o
     JOIN program_studi ps ON ps.id = o.program_studi_id
     LEFT JOIN fakultas f ON f.id = ps.fakultas_id
     WHERE o.id = ? LIMIT 1`,
    [outlineId],
  );
  if (!row?.ps_kode || !row?.f_kode) return null;
  return previewNomorSk(queryable, {
    programStudiId: row.program_studi_id,
    jenisSk: await jenisSkForOutline(queryable, outlineId),
    fakultasKode: row.f_kode,
    prodiKode: row.ps_kode,
  });
}

const VALID_FILE_TYPES = [
  "PENGAJUAN_DISPOSISI_PEMBIMBING",
  "TRANSKRIP_NILAI",
  "KARTU_KONSULTASI_OUTLINE",
  "FILE_OUTLINE",
  "HALAMAN_PERSETUJUAN",
  "SK_PENUNJUKAN_PEMBIMBING",
  "SURAT_KETERANGAN",
  "SURAT_PENGANTAR_PENELITIAN",
  "SURAT_PENYELESAIAN_SKRIPSI",
];

const VALID_SK_STATUSES = [
  "DRAFT",
  "SUBMITTED",
  "NEED_REVISION",
  "VERIFIED",
  "COMPLETED",
];

const REQUIRED_FILE_TYPES = [
  "PENGAJUAN_DISPOSISI_PEMBIMBING",
  "TRANSKRIP_NILAI",
  "KARTU_KONSULTASI_OUTLINE",
  "FILE_OUTLINE",
  "HALAMAN_PERSETUJUAN",
];
// System-generated/approved files are inserted VERIFIED; only these are reviewable or re-uploadable
const REVIEWABLE_FILE_TYPES = ["TRANSKRIP_NILAI"];
const VALID_FILE_STATUSES = ["SUBMITTED", "NEED_REUPLOAD", "VERIFIED"];

async function findUnverifiedRequiredFiles(queryable, skId) {
  const [rows] = await queryable.query(
    `SELECT file_type, status FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ?`,
    [skId],
  );
  const statusByType = Object.fromEntries(rows.map((r) => [r.file_type, r.status]));
  return REQUIRED_FILE_TYPES.filter((t) => statusByType[t] !== "VERIFIED");
}

// Only DELETE when there is a file to replace: a DELETE that matches nothing locks the end of the index,
// so two SKs getting their first files at once deadlock.
async function upsertSkFile(
  conn,
  skPenelitianId,
  fileType,
  fileName,
  mimeType,
  fileContent,
  source,
  status = "SUBMITTED",
) {
  const [existing] = await conn.query(
    `SELECT id FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND file_type = ? LIMIT 1`,
    [skPenelitianId, fileType],
  );
  if (existing.length > 0) {
    await conn.query(
      `DELETE FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND file_type = ?`,
      [skPenelitianId, fileType],
    );
  }
  await conn.query(
    `INSERT INTO pengajuan_sk_penelitian_files
       (pengajuan_sk_penelitian_id, file_type, file_name, mime_type, file_content, source, status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      skPenelitianId,
      fileType,
      fileName,
      mimeType ?? null,
      fileContent,
      source,
      status,
    ],
  );
}

function parseOutlineId(req) {
  const id = Number(req.params.outlineId);
  return Number.isFinite(id) && id > 0 ? id : null;
}

// The owning student, Sekretariat, the Kaprodi of the student's prodi and the Dekan of its fakultas.
// Returns { found, allowed }: found is false when the outline doesn't exist.
async function checkSkReadAccess(req, outlineId) {
  const [[outline]] = await db.query(
    `SELECT o.npm, o.program_studi_id, ps.fakultas_id
     FROM outline o
     JOIN program_studi ps ON ps.id = o.program_studi_id
     WHERE o.id = ? LIMIT 1`,
    [outlineId],
  );
  if (!outline) return { found: false, allowed: false };
  if (req.user.hasRole("SEKRETARIAT")) return { found: true, allowed: true };
  if (req.user.hasRole("STUDENT")) {
    return {
      found: true,
      allowed: (await getStudentNpm(req.user.id)) === outline.npm,
    };
  }
  if (
    req.user.hasRole("KAPRODI") &&
    (await isKaprodiOfProgramStudi(req.user.id, outline.program_studi_id))
  ) {
    return { found: true, allowed: true };
  }
  if (req.user.hasRole("DEKAN")) {
    const fakultasIds = await getDekanFakultasIds(req.user.id);
    return { found: true, allowed: fakultasIds.includes(Number(outline.fakultas_id)) };
  }
  return { found: true, allowed: false };
}

async function notifySekretariat(conn, type, message) {
  const [sekRows] = await conn.query(
    `SELECT u.id FROM users u
     JOIN user_roles ur ON ur.user_id = u.id
     JOIN roles r ON r.id = ur.role_id
     WHERE r.code = 'SEKRETARIAT'`,
  );
  for (const sek of sekRows) {
    await insertNotification(conn, sek.id, type, message, "/sekretariat/sk-penelitian");
  }
}

exports.initSkPenelitian = async (req, res, next) => {
  let conn = null;
  let txStarted = false;
  try {
    if (req.user.userType !== "STUDENT") {
      return res.status(403).json({
        ok: false,
        message: "Hanya mahasiswa yang dapat menginisiasi SK Penulisan",
      });
    }

    const outlineId = parseOutlineId(req);
    if (!outlineId) {
      return res.status(400).json({ ok: false, message: "ID outline tidak valid" });
    }

    const npm = await getStudentNpm(req.user.id);
    if (!npm) {
      return res
        .status(400)
        .json({ ok: false, message: "Mahasiswa tidak valid" });
    }

    const [outlineRows] = await db.query(
      `SELECT id FROM outline WHERE id = ? AND npm = ? AND status = 'ACCEPTED' LIMIT 1`,
      [outlineId, npm],
    );
    if (outlineRows.length === 0) {
      return res
        .status(404)
        .json({ ok: false, message: "Outline tidak ditemukan" });
    }

    const [kartuRows] = await db.query(
      `SELECT k.id FROM kartu_konsultasi_outline k
       WHERE k.outline_id = ? AND k.is_completed = 1
       LIMIT 1`,
      [outlineId],
    );
    if (kartuRows.length === 0) {
      return res.status(400).json({
        ok: false,
        message: "Kartu konsultasi outline belum selesai",
      });
    }

    const skName = await getSkPenulisanNameForOutline(db, outlineId);

    const [existingRows] = await db.query(
      `SELECT id FROM pengajuan_sk_penelitian WHERE outline_id = ? LIMIT 1`,
      [outlineId],
    );
    if (existingRows.length > 0) {
      return res
        .status(409)
        .json({ ok: false, message: `${skName} sudah dibuat` });
    }

    const { message: periodMessage } = await getSkSubmissionPeriod(db);
    if (periodMessage) {
      return res.status(409).json({ ok: false, message: periodMessage });
    }

    await assertNotEnded(db, { outlineId });

    // Rendered before the transaction so Chromium never runs while the outline is locked; the
    // transaction compares the fingerprint of everything the page prints and refuses if it moved.
    const halaman = await generateHalamanPersetujuanFile(db, outlineId);

    conn = await db.getConnection();
    await conn.beginTransaction();
    txStarted = true;

    await assertAttemptActive(conn, { outlineId });

    const [existingNow] = await conn.query(
      `SELECT id FROM pengajuan_sk_penelitian WHERE outline_id = ? LIMIT 1`,
      [outlineId],
    );
    if (existingNow.length > 0) {
      await conn.rollback();
      txStarted = false;
      return res
        .status(409)
        .json({ ok: false, message: `${skName} sudah dibuat` });
    }

    if ((await halamanPersetujuanFingerprint(conn, outlineId)) !== halaman.fingerprint) {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({
        ok: false,
        message: "Data berubah saat sedang diproses. Silakan muat ulang dan coba lagi.",
      });
    }

    const [ins] = await conn.query(
      `INSERT INTO pengajuan_sk_penelitian (outline_id, status) VALUES (?, 'DRAFT')`,
      [outlineId],
    );
    const skId = ins.insertId;

    await conn.query(
      `INSERT INTO pengajuan_sk_penelitian_files
         (pengajuan_sk_penelitian_id, file_type, file_name, mime_type, file_content, source, status)
       VALUES (?, 'HALAMAN_PERSETUJUAN', ?, ?, ?, 'SYSTEM', 'VERIFIED')`,
      [skId, halaman.fileName, halaman.mimeType, halaman.content],
    );

    await conn.commit();
    txStarted = false;

    return res.status(201).json({
      ok: true,
      message: `${skName} dibuat`,
      data: { id: skId },
    });
  } catch (err) {
    try {
      if (conn && txStarted) await conn.rollback();
    } catch (_) {}
    // A double-clicked init loses to the first one on uq_sk_outline_id.
    if (err?.code === "ER_DUP_ENTRY") {
      return res
        .status(409)
        .json({ ok: false, message: "SK Penulisan sudah dibuat" });
    }
    next(err);
  } finally {
    if (conn) conn.release();
  }
};

exports.getSkPenelitian = async (req, res, next) => {
  try {
    const outlineId = parseOutlineId(req);
    if (!outlineId) {
      return res.status(400).json({ ok: false, message: "ID outline tidak valid" });
    }

    const access = await checkSkReadAccess(req, outlineId);
    if (!access.found) {
      return res
        .status(404)
        .json({ ok: false, message: "SK Penulisan tidak ditemukan" });
    }
    if (!access.allowed) {
      return res.status(403).json({ ok: false, message: "Anda tidak memiliki akses" });
    }

    const [skRows] = await db.query(
      `SELECT
         sk.*,
         o.npm,
         m.nama AS nama_mahasiswa,
         m.tahap_tugas_akhir,
         o.judul AS judul_skripsi,
         ps.nama AS program_studi_nama
       FROM pengajuan_sk_penelitian sk
       JOIN outline o ON o.id = sk.outline_id
       LEFT JOIN mahasiswa m ON m.npm = o.npm
       LEFT JOIN program_studi ps ON ps.id = o.program_studi_id
       WHERE sk.outline_id = ?
       LIMIT 1`,
      [outlineId],
    );
    const sk = skRows[0] ?? null;
    if (!sk) {
      return res
        .status(404)
        .json({ ok: false, message: "SK Penulisan tidak ditemukan" });
    }

    const [files] = await db.query(
      `SELECT id, file_type, file_name, mime_type, source, status, catatan_sekretariat, created_at
       FROM pengajuan_sk_penelitian_files
       WHERE pengajuan_sk_penelitian_id = ?
       ORDER BY file_type ASC`,
      [sk.id],
    );

    // Shown to Sekretariat before VERIFY and sent back with it (expectedNomorSurat).
    sk.nomor_surat_perkiraan =
      sk.status === "SUBMITTED" && req.user.hasRole("SEKRETARIAT")
        ? await previewNomorSkForOutline(db, outlineId)
        : null;

    const { missingSignatures, missingFields } =
      sk.status !== "COMPLETED" &&
      req.user.hasRole("SEKRETARIAT") &&
      !(await isAttemptEnded(db, { outlineId }))
        ? await skEarlyWarnings(outlineId)
        : NO_PROBLEMS;

    return res.json({ ok: true, data: { sk, files, missingSignatures, missingFields } });
  } catch (err) {
    next(err);
  }
};

exports.submitSkPenelitian = async (req, res, next) => {
  let conn = null;
  let txStarted = false;
  try {
    if (req.user.userType !== "STUDENT") {
      return res
        .status(403)
        .json({ ok: false, message: "Hanya mahasiswa yang dapat mengajukan SK Penulisan" });
    }

    const outlineId = parseOutlineId(req);
    if (!outlineId) {
      return res.status(400).json({ ok: false, message: "ID outline tidak valid" });
    }

    const npm = await getStudentNpm(req.user.id);
    if (!npm) {
      return res
        .status(400)
        .json({ ok: false, message: "Mahasiswa tidak valid" });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();
    txStarted = true;

    await assertAttemptActive(conn, { outlineId });

    const [skRows] = await conn.query(
      `SELECT sk.*
       FROM pengajuan_sk_penelitian sk
       JOIN outline o ON o.id = sk.outline_id
       WHERE sk.outline_id = ? AND o.npm = ?
       LIMIT 1 FOR UPDATE`,
      [outlineId, npm],
    );
    const sk = skRows[0] ?? null;
    if (!sk) {
      await conn.rollback();
      txStarted = false;
      return res
        .status(404)
        .json({ ok: false, message: "SK Penulisan tidak ditemukan" });
    }
    // A returned SK (NEED_REVISION) is fixed through resubmit, which takes the re-uploaded files.
    if (sk.status !== "DRAFT") {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({
        ok: false,
        message: "SK Penulisan hanya bisa diajukan saat berstatus Draft",
      });
    }

    const { period, message: periodMessage } = await getSkSubmissionPeriod(conn);
    if (!period) {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({ ok: false, message: periodMessage });
    }

    const [kartuRows] = await conn.query(
      `SELECT id, file_content, file_name, mime_type
       FROM kartu_konsultasi_outline
       WHERE outline_id = ?
       LIMIT 1`,
      [outlineId],
    );
    if (kartuRows.length === 0) {
      await conn.rollback();
      txStarted = false;
      return res.status(400).json({
        ok: false,
        message: "Kartu konsultasi outline tidak ditemukan",
      });
    }
    const kartuFile = kartuRows[0];
    if (!kartuFile.file_content) {
      await conn.rollback();
      txStarted = false;
      return res.status(400).json({
        ok: false,
        message: "File kartu konsultasi outline belum digenerate",
      });
    }

    const [outlineRows] = await conn.query(
      `SELECT s.file_outline, s.file_outline_name
       FROM konsultasi_outline_submission s
       INNER JOIN konsultasi_outline_stage st ON st.id = s.konsultasi_outline_stage_id
       WHERE st.kartu_konsultasi_outline_id = ?
       ORDER BY s.submitted_at DESC
       LIMIT 1`,
      [kartuFile.id],
    );
    if (outlineRows.length === 0) {
      await conn.rollback();
      txStarted = false;
      return res
        .status(400)
        .json({ ok: false, message: "File outline skripsi tidak ditemukan" });
    }
    const outlineRow = outlineRows[0];

    const [transkripRows] = await conn.query(
      `SELECT pf.file_content, pf.file_name
       FROM pengajuan_disposisi_pembimbing_file pf
       JOIN pengajuan_disposisi_pembimbing pj ON pj.id = pf.pengajuan_disposisi_pembimbing_id
       WHERE pj.outline_id = ? AND pf.file_type = 'TRANSKRIP' LIMIT 1`,
      [outlineId],
    );
    if (transkripRows.length === 0) {
      await conn.rollback();
      txStarted = false;
      return res.status(400).json({
        ok: false,
        message:
          "File transkrip nilai tidak ditemukan pada pengajuan disposisi pembimbing",
      });
    }
    const transkripRow = transkripRows[0];

    // The formulir is generated when Kaprodi approves the disposisi.
    const [formulirRows] = await conn.query(
      `SELECT pf.file_content, pf.file_name
       FROM pengajuan_disposisi_pembimbing_file pf
       JOIN pengajuan_disposisi_pembimbing pj ON pj.id = pf.pengajuan_disposisi_pembimbing_id
       WHERE pj.outline_id = ? AND pf.file_type = 'PENGAJUAN_DISPOSISI_PEMBIMBING' LIMIT 1`,
      [outlineId],
    );
    if (formulirRows.length === 0) {
      await conn.rollback();
      txStarted = false;
      return res.status(400).json({
        ok: false,
        message: "File formulir pengajuan disposisi pembimbing tidak ditemukan",
      });
    }
    const formulirRow = formulirRows[0];

    await upsertSkFile(
      conn,
      sk.id,
      "PENGAJUAN_DISPOSISI_PEMBIMBING",
      formulirRow.file_name,
      MIME_PDF,
      formulirRow.file_content,
      "SYSTEM",
      "VERIFIED",
    );
    await upsertSkFile(
      conn,
      sk.id,
      "TRANSKRIP_NILAI",
      transkripRow.file_name,
      mimeFromFileName(transkripRow.file_name),
      transkripRow.file_content,
      "SYSTEM",
    );
    await upsertSkFile(
      conn,
      sk.id,
      "KARTU_KONSULTASI_OUTLINE",
      kartuFile.file_name,
      kartuFile.mime_type ?? mimeFromFileName(kartuFile.file_name),
      kartuFile.file_content,
      "SYSTEM",
      "VERIFIED",
    );
    await upsertSkFile(
      conn,
      sk.id,
      "FILE_OUTLINE",
      outlineRow.file_outline_name,
      mimeFromFileName(outlineRow.file_outline_name),
      outlineRow.file_outline,
      "SYSTEM",
      "VERIFIED",
    );
    await conn.query(
      `UPDATE pengajuan_sk_penelitian
       SET status = 'SUBMITTED', submission_period_id = ?,
           submitted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [period.id, sk.id],
    );

    const skName = await getSkPenulisanNameForOutline(conn, outlineId);
    const [[studentRow]] = await conn.query(
      `SELECT nama FROM mahasiswa WHERE npm = ? LIMIT 1`,
      [npm],
    );
    await notifySekretariat(
      conn,
      "SK_SUBMITTED",
      `Mahasiswa ${studentRow?.nama ?? npm} mengajukan ${skName}`,
    );

    await conn.commit();
    txStarted = false;

    return res.json({ ok: true, message: `${skName} berhasil diajukan` });
  } catch (err) {
    try {
      if (conn && txStarted) await conn.rollback();
    } catch (_) {}
    next(err);
  } finally {
    if (conn) conn.release();
  }
};

exports.reviewSkFile = async (req, res, next) => {
  let conn = null;
  let txStarted = false;
  try {
    if (!req.user.hasRole("SEKRETARIAT")) {
      return res.status(403).json({
        ok: false,
        message: "Hanya Sekretariat yang dapat mereview berkas SK Penulisan",
      });
    }

    const outlineId = parseOutlineId(req);
    if (!outlineId) {
      return res.status(400).json({ ok: false, message: "ID outline tidak valid" });
    }

    const fileType = req.params.fileType;
    if (!REVIEWABLE_FILE_TYPES.includes(fileType)) {
      return res.status(400).json({
        ok: false,
        message: REQUIRED_FILE_TYPES.includes(fileType)
          ? `File ${fileType} diverifikasi otomatis oleh sistem dan tidak dapat direview`
          : `fileType tidak valid: ${fileType}. Harus salah satu dari: ${REVIEWABLE_FILE_TYPES.join(", ")}`,
      });
    }

    const { status, catatanSekretariat } = req.body ?? {};
    if (!VALID_FILE_STATUSES.includes(status)) {
      return res.status(400).json({
        ok: false,
        message: `status harus salah satu dari: ${VALID_FILE_STATUSES.join(", ")}`,
      });
    }

    const catatan = catatanSekretariat ? String(catatanSekretariat).trim() : null;
    if (catatan && catatan.length > 5000) {
      return res
        .status(400)
        .json({ ok: false, message: "Catatan maksimal 5000 karakter" });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();
    txStarted = true;

    const [[sk]] = await conn.query(
      `SELECT id, status FROM pengajuan_sk_penelitian WHERE outline_id = ? LIMIT 1 FOR UPDATE`,
      [outlineId],
    );
    if (!sk) {
      await conn.rollback();
      txStarted = false;
      return res
        .status(404)
        .json({ ok: false, message: "SK Penulisan tidak ditemukan" });
    }
    // While the student is fixing a returned SK, the file decisions that sent it back stay fixed.
    if (sk.status !== "SUBMITTED") {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({
        ok: false,
        message: "Review berkas hanya bisa dilakukan saat pengajuan menunggu verifikasi",
      });
    }

    const [[fileRow]] = await conn.query(
      `SELECT id FROM pengajuan_sk_penelitian_files
       WHERE pengajuan_sk_penelitian_id = ? AND file_type = ? LIMIT 1`,
      [sk.id, fileType],
    );
    if (!fileRow) {
      await conn.rollback();
      txStarted = false;
      return res
        .status(404)
        .json({ ok: false, message: `File ${fileType} tidak ditemukan` });
    }

    await conn.query(
      `UPDATE pengajuan_sk_penelitian_files SET status = ?, catatan_sekretariat = ? WHERE id = ?`,
      [status, catatan, fileRow.id],
    );

    await conn.commit();
    txStarted = false;

    return res.json({
      ok: true,
      message: `Status file ${fileType} diperbarui`,
    });
  } catch (err) {
    try {
      if (conn && txStarted) await conn.rollback();
    } catch (_) {}
    next(err);
  } finally {
    if (conn) conn.release();
  }
};

// Sekretariat's final decision: VERIFY or NEED_REVISION. There is no reject (decided 2026-11-12):
// a rejected SK left the student with an ACCEPTED outline they could neither restart nor re-submit.
exports.reviewSkPenelitian = async (req, res, next) => {
  let conn = null;
  let txStarted = false;
  try {
    if (!req.user.hasRole("SEKRETARIAT")) {
      return res.status(403).json({
        ok: false,
        message: "Hanya Sekretariat yang dapat memverifikasi SK Penulisan",
      });
    }

    const outlineId = parseOutlineId(req);
    if (!outlineId) {
      return res.status(400).json({ ok: false, message: "ID outline tidak valid" });
    }

    const { action, catatanSekretariat } = req.body ?? {};
    const expected = parseExpectedNomorSk(req.body?.expectedNomorSurat);
    if (expected.error) {
      return res.status(400).json({ ok: false, message: expected.error });
    }
    if (action !== "VERIFY" && action !== "NEED_REVISION") {
      return res.status(400).json({
        ok: false,
        message: "Aksi harus 'VERIFY' atau 'NEED_REVISION'",
      });
    }
    if (
      action === "NEED_REVISION" &&
      (!catatanSekretariat || !String(catatanSekretariat).trim())
    ) {
      return res
        .status(400)
        .json({ ok: false, message: "Catatan Sekretariat wajib diisi" });
    }
    const catatan = catatanSekretariat ? String(catatanSekretariat).trim() : null;
    if (catatan && catatan.length > 5000) {
      return res
        .status(400)
        .json({ ok: false, message: "Catatan maksimal 5000 karakter" });
    }

    // VERIFY renders every document (each launches its own Chromium) with the pool, before any
    // lock is taken. The number printed on the SK is the previewed one; the transaction takes the
    // real number under the program_studi lock and refuses if it differs, or if anything printed
    // changed, so the SK is never stored with a number other than the one it shows.
    let prepared = null;
    if (action === "VERIFY") {
      const [[skNow]] = await db.query(
        `SELECT id, status FROM pengajuan_sk_penelitian WHERE outline_id = ? LIMIT 1`,
        [outlineId],
      );
      if (!skNow) {
        return res
          .status(404)
          .json({ ok: false, message: "SK Penulisan tidak ditemukan" });
      }
      if (skNow.status !== "SUBMITTED") {
        return res.status(409).json({
          ok: false,
          message: "SK Penulisan harus berstatus menunggu verifikasi untuk difinalisasi",
        });
      }
      const unverifiedNow = await findUnverifiedRequiredFiles(db, skNow.id);
      if (unverifiedNow.length > 0) {
        return res.status(400).json({
          ok: false,
          message: `File berikut belum diverifikasi: ${unverifiedNow.join(", ")}`,
        });
      }

      const jenisSk = await jenisSkForOutline(db, outlineId);
      const now = new Date();
      const inputs = await loadSkInputs(db, outlineId, jenisSk);
      const nomorSurat = await previewNomorSk(db, {
        programStudiId: inputs.kartu.program_studi_id,
        jenisSk,
        fakultasKode: inputs.ps.f_kode,
        prodiKode: inputs.ps.ps_kode,
        date: now,
      });
      assertExpectedNomorSk(expected.value, nomorSurat);
      prepared = {
        jenisSk,
        now,
        nomorSurat,
        programStudiId: inputs.kartu.program_studi_id,
        fingerprint: skInputsFingerprint(inputs, jenisSk),
        files: await renderSkDocuments(inputs, { jenisSk, now, nomorSurat }),
      };
    }

    conn = await db.getConnection();
    await conn.beginTransaction();
    txStarted = true;

    // Same lock order as the student's submit/resubmit (outline, then SK): VERIFY later inserts the
    // skripsi, whose FK takes a lock on this outline.
    await conn.query(`SELECT id FROM outline WHERE id = ? FOR UPDATE`, [outlineId]);
    const [skRows] = await conn.query(
      `SELECT * FROM pengajuan_sk_penelitian WHERE outline_id = ? LIMIT 1 FOR UPDATE`,
      [outlineId],
    );
    if (prepared) await lockProgramStudi(conn, prepared.programStudiId);
    const sk = skRows[0] ?? null;
    if (!sk) {
      await conn.rollback();
      txStarted = false;
      return res
        .status(404)
        .json({ ok: false, message: "SK Penulisan tidak ditemukan" });
    }
    if (sk.status !== "SUBMITTED") {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({
        ok: false,
        message: "SK Penulisan harus berstatus menunggu verifikasi untuk difinalisasi",
      });
    }

    const [skStudentRows] = await conn.query(
      `SELECT u.id FROM users u
       JOIN outline o ON o.npm = u.npm AND o.id = ?
       LIMIT 1`,
      [outlineId],
    );
    const studentUserIdForSk = skStudentRows[0]?.id ?? null;

    const [fileRows] = await conn.query(
      `SELECT file_type, status FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ?`,
      [sk.id],
    );
    const fileMap = Object.fromEntries(
      fileRows.map((f) => [f.file_type, f.status]),
    );

    if (action === "NEED_REVISION") {
      // The student can only answer a revision by re-uploading a NEED_REUPLOAD file.
      const toReupload = REVIEWABLE_FILE_TYPES.filter(
        (t) => fileMap[t] === "NEED_REUPLOAD",
      );
      if (toReupload.length === 0) {
        await conn.rollback();
        txStarted = false;
        return res.status(400).json({
          ok: false,
          message:
            "Tandai minimal satu berkas sebagai Perlu Upload Ulang sebelum mengembalikan pengajuan",
        });
      }

      await conn.query(
        `UPDATE pengajuan_sk_penelitian
         SET status = 'NEED_REVISION',
             catatan_sekretariat = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [catatan, sk.id],
      );
      if (studentUserIdForSk) {
        const skName = await getSkPenulisanNameForOutline(conn, outlineId);
        await insertNotification(
          conn,
          studentUserIdForSk,
          "SK_FILE_NEED_REUPLOAD",
          `Sekretariat meminta Anda mengunggah ulang dokumen ${skName}`,
          "/student/sk-penelitian",
        );
      }
      await conn.commit();
      txStarted = false;
      return res.json({
        ok: true,
        message: "SK Penulisan dikembalikan untuk revisi",
      });
    }

    const unverified = REQUIRED_FILE_TYPES.filter(
      (t) => fileMap[t] !== "VERIFIED",
    );
    if (unverified.length > 0) {
      await conn.rollback();
      txStarted = false;
      return res.status(400).json({
        ok: false,
        message: `File berikut belum diverifikasi: ${unverified.join(", ")}`,
      });
    }

    const { jenisSk, now } = prepared;
    const currentJenisSk = await jenisSkForOutline(conn, outlineId);
    const inputs = await loadSkInputs(conn, outlineId, currentJenisSk);
    if (
      currentJenisSk !== jenisSk ||
      skInputsFingerprint(inputs, currentJenisSk) !== prepared.fingerprint
    ) {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({
        ok: false,
        message: "Data SK berubah saat sedang diproses. Silakan muat ulang dan coba lagi.",
      });
    }

    const nomorSurat = await nextNomorSk(conn, {
      programStudiId: inputs.kartu.program_studi_id,
      jenisSk,
      fakultasKode: inputs.ps.f_kode,
      prodiKode: inputs.ps.ps_kode,
      date: now,
    });
    if (nomorSurat !== prepared.nomorSurat) {
      throw Object.assign(
        new Error(
          `Nomor SK berubah dari ${prepared.nomorSurat} menjadi ${nomorSurat} karena ada SK lain yang diterbitkan lebih dulu. Periksa nomor baru, lalu verifikasi lagi.`,
        ),
        { statusCode: 409 },
      );
    }
    assertExpectedNomorSk(expected.value, nomorSurat);

    await conn.query(
      `UPDATE pengajuan_sk_penelitian
       SET status = 'COMPLETED',
           jenis_sk = ?,
           nomor_surat = ?,
           catatan_sekretariat = ?,
           verified_by_user_id = ?,
           verified_at = ?,
           completed_at = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [jenisSk, nomorSurat, catatan, req.user.id, now, now, sk.id],
    );

    for (const file of prepared.files) {
      await upsertSkFile(
        conn,
        sk.id,
        file.fileType,
        file.fileName,
        MIME_PDF,
        Buffer.from(file.buffer).toString("base64"),
        "GENERATED",
        "VERIFIED",
      );
    }

    const [[skripsiSource]] = await conn.query(
      `SELECT o.npm, o.judul AS judul, o.program_studi_id,
              o.pembimbing1_nidn, o.pembimbing2_nidn, k.outline_id,
              COALESCE(pj.perlu_surat_pengantar, 0) AS perlu_surat_pengantar
       FROM kartu_konsultasi_outline k
       JOIN outline o ON o.id = k.outline_id
       LEFT JOIN pengajuan_disposisi_pembimbing pj ON pj.outline_id = o.id
       WHERE k.outline_id = ?
       LIMIT 1`,
      [outlineId],
    );
    if (skripsiSource) {
      await conn.query(
        `INSERT INTO skripsi
           (npm, outline_id, judul, status, jalur, program_studi_id,
            pembimbing1_nidn, pembimbing2_nidn, perlu_surat_pengantar)
         VALUES (?, ?, ?, 'IN_PROGRESS', ?, ?, ?, ?, ?)`,
        [
          skripsiSource.npm,
          skripsiSource.outline_id,
          skripsiSource.judul,
          jenisSk,
          skripsiSource.program_studi_id ?? null,
          skripsiSource.pembimbing1_nidn ?? null,
          skripsiSource.pembimbing2_nidn ?? null,
          skripsiSource.perlu_surat_pengantar ? 1 : 0,
        ],
      );
    }

    if (studentUserIdForSk) {
      await insertNotification(
        conn,
        studentUserIdForSk,
        "SK_COMPLETED",
        `${skPenulisanName(jenisSk)} Anda telah diverifikasi`,
        "/student/sk-penelitian",
      );
    }

    await conn.commit();
    txStarted = false;

    return res.json({
      ok: true,
      message: `${skPenulisanName(jenisSk)} diverifikasi dan diselesaikan`,
    });
  } catch (err) {
    try {
      if (conn && txStarted) await conn.rollback();
    } catch (_) {}
    next(err);
  } finally {
    if (conn) conn.release();
  }
};

exports.resubmitSkPenelitian = async (req, res, next) => {
  let conn = null;
  let txStarted = false;
  try {
    if (req.user.userType !== "STUDENT") {
      return res.status(403).json({
        ok: false,
        message: "Hanya mahasiswa yang dapat mengajukan ulang SK Penulisan",
      });
    }

    const outlineId = parseOutlineId(req);
    if (!outlineId) {
      return res.status(400).json({ ok: false, message: "ID outline tidak valid" });
    }

    const { files } = req.body ?? {};
    if (!Array.isArray(files) || files.length === 0) {
      return res
        .status(400)
        .json({ ok: false, message: "files harus berisi minimal 1 entri" });
    }
    for (const f of files) {
      if (!f?.fileType || !String(f.fileType).trim()) {
        return res
          .status(400)
          .json({ ok: false, message: "Setiap file harus memiliki fileType" });
      }
      if (!REVIEWABLE_FILE_TYPES.includes(f.fileType)) {
        return res.status(400).json({
          ok: false,
          message: `fileType tidak valid: ${f.fileType}. Harus salah satu dari: ${REVIEWABLE_FILE_TYPES.join(", ")}`,
        });
      }
      if (typeof f.content !== "string" || !f.content.trim()) {
        return res.status(400).json({
          ok: false,
          message: `Isi file wajib diisi untuk ${f.fileType}`,
        });
      }
      if (typeof f.name !== "string" || !f.name.trim()) {
        return res
          .status(400)
          .json({ ok: false, message: `Nama file wajib diisi untuk ${f.fileType}` });
      }
    }
    const fileTypes = files.map((f) => f.fileType);
    if (new Set(fileTypes).size !== fileTypes.length) {
      return res
        .status(400)
        .json({ ok: false, message: "fileType tidak boleh duplikat" });
    }

    const npm = await getStudentNpm(req.user.id);
    if (!npm) {
      return res
        .status(400)
        .json({ ok: false, message: "Mahasiswa tidak valid" });
    }

    // A Seminar Bisnis Digital student's transkrip is the Data Perkembangan Akademik, which the
    // disposisi step accepts as PDF/JPG/PNG only.
    const seminar = await isSeminarStudent(db, npm);
    for (const f of files) {
      const uploadError = validateUpload(
        f.content,
        f.name.trim(),
        seminar ? UPLOAD_RULES.SCAN : UPLOAD_RULES.TRANSKRIP,
        seminar ? "Data Perkembangan Akademik" : "File transkrip nilai",
      );
      if (uploadError) {
        return res.status(400).json({ ok: false, message: uploadError });
      }
    }

    await assertNotEnded(db, { outlineId });

    conn = await db.getConnection();
    await conn.beginTransaction();
    txStarted = true;

    await assertAttemptActive(conn, { outlineId });

    const [skRows] = await conn.query(
      `SELECT sk.*
       FROM pengajuan_sk_penelitian sk
       JOIN outline o ON o.id = sk.outline_id
       WHERE sk.outline_id = ? AND o.npm = ?
       LIMIT 1 FOR UPDATE`,
      [outlineId, npm],
    );
    const sk = skRows[0] ?? null;
    if (!sk) {
      await conn.rollback();
      txStarted = false;
      return res
        .status(404)
        .json({ ok: false, message: "SK Penulisan tidak ditemukan" });
    }
    if (sk.status !== "NEED_REVISION") {
      await conn.rollback();
      txStarted = false;
      return res.status(409).json({
        ok: false,
        message: "SK Penulisan harus berstatus Perlu Revisi untuk diajukan ulang",
      });
    }

    for (const f of files) {
      const [fileRows] = await conn.query(
        `SELECT status FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND file_type = ? LIMIT 1`,
        [sk.id, f.fileType],
      );
      if (fileRows.length === 0) {
        await conn.rollback();
        txStarted = false;
        return res
          .status(404)
          .json({ ok: false, message: `File ${f.fileType} tidak ditemukan` });
      }
      if (fileRows[0].status !== "NEED_REUPLOAD") {
        await conn.rollback();
        txStarted = false;
        return res.status(400).json({
          ok: false,
          message: `File ${f.fileType} tidak sedang diminta unggah ulang`,
        });
      }
    }

    for (const f of files) {
      const fileName = String(f.name).trim();
      await upsertSkFile(
        conn,
        sk.id,
        f.fileType,
        fileName,
        mimeFromFileName(fileName),
        String(f.content),
        "UPLOADED",
      );
    }

    await conn.query(
      `UPDATE pengajuan_sk_penelitian SET status = 'SUBMITTED', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [sk.id],
    );

    const skName = await getSkPenulisanNameForOutline(conn, outlineId);
    const [[studentRow]] = await conn.query(
      `SELECT nama FROM mahasiswa WHERE npm = ? LIMIT 1`,
      [npm],
    );
    await notifySekretariat(
      conn,
      "SK_RESUBMITTED",
      `Mahasiswa ${studentRow?.nama ?? npm} mengajukan ulang ${skName}`,
    );

    await conn.commit();
    txStarted = false;

    return res.json({ ok: true, message: "File berhasil diajukan ulang" });
  } catch (err) {
    try {
      if (conn && txStarted) await conn.rollback();
    } catch (_) {}
    next(err);
  } finally {
    if (conn) conn.release();
  }
};

exports.getSkFile = async (req, res, next) => {
  try {
    const outlineId = parseOutlineId(req);
    if (!outlineId) {
      return res.status(400).json({ ok: false, message: "ID outline tidak valid" });
    }

    const fileType = req.params.fileType;
    if (!VALID_FILE_TYPES.includes(fileType)) {
      return res.status(400).json({
        ok: false,
        message: `fileType tidak valid. Harus salah satu dari: ${VALID_FILE_TYPES.join(", ")}`,
      });
    }

    const access = await checkSkReadAccess(req, outlineId);
    if (!access.found) {
      return res
        .status(404)
        .json({ ok: false, message: "SK Penulisan tidak ditemukan" });
    }
    if (!access.allowed) {
      return res.status(403).json({ ok: false, message: "Anda tidak memiliki akses" });
    }

    const [fileRows] = await db.query(
      `SELECT f.id, f.file_type, f.file_name, f.mime_type, f.file_content, f.source, f.created_at
       FROM pengajuan_sk_penelitian_files f
       JOIN pengajuan_sk_penelitian sk ON sk.id = f.pengajuan_sk_penelitian_id
       WHERE sk.outline_id = ? AND f.file_type = ?
       ORDER BY f.created_at DESC
       LIMIT 1`,
      [outlineId, fileType],
    );
    const file = fileRows[0] ?? null;
    if (!file) {
      return res
        .status(404)
        .json({ ok: false, message: `File ${fileType} tidak ditemukan` });
    }

    return res.json({ ok: true, data: file });
  } catch (err) {
    next(err);
  }
};

const LIST_SELECT = `
  SELECT
    sk.id,
    sk.jenis_sk,
    sk.outline_id,
    sk.status,
    sk.catatan_sekretariat,
    sk.submitted_at,
    sk.updated_at,
    sk.verified_at,
    sk.completed_at,
    sk.created_at,
    o.npm,
    m.nama AS nama_mahasiswa,
    m.tahap_tugas_akhir,
    o.judul AS judul_skripsi,
    sk.submission_period_id,
    o.program_studi_id,
    ps.nama AS program_studi_nama,
    pk.created_at AS diakhiri_at,
    pk.alasan AS diakhiri_alasan,
    EXISTS(
      SELECT 1 FROM pengajuan_sk_penelitian_files f
      WHERE f.pengajuan_sk_penelitian_id = sk.id AND f.file_type = 'SK_PENUNJUKAN_PEMBIMBING'
    ) AS has_sk_penunjukan_pembimbing,
    EXISTS(
      SELECT 1 FROM pengajuan_sk_penelitian_files f
      WHERE f.pengajuan_sk_penelitian_id = sk.id AND f.file_type = 'SURAT_KETERANGAN'
    ) AS has_surat_keterangan,
    EXISTS(
      SELECT 1 FROM pengajuan_sk_penelitian_files f
      WHERE f.pengajuan_sk_penelitian_id = sk.id AND f.file_type = 'SURAT_PENGANTAR_PENELITIAN'
    ) AS has_surat_pengantar_penelitian,
    EXISTS(
      SELECT 1 FROM pengajuan_sk_penelitian_files f
      WHERE f.pengajuan_sk_penelitian_id = sk.id AND f.file_type = 'SURAT_PENYELESAIAN_SKRIPSI'
    ) AS has_surat_penyelesaian_skripsi
  FROM pengajuan_sk_penelitian sk
  JOIN outline o ON o.id = sk.outline_id
  LEFT JOIN mahasiswa m ON m.npm = o.npm
  LEFT JOIN program_studi ps ON ps.id = o.program_studi_id
  LEFT JOIN pengakhiran_skripsi pk ON pk.outline_id = o.id`;

exports.listSkForSekretariat = async (req, res, next) => {
  try {
    if (!req.user.hasRole("SEKRETARIAT")) {
      return res.status(403).json({
        ok: false,
        message: "Hanya Sekretariat yang dapat mengakses fitur ini",
      });
    }

    const statusParam = req.query?.status;
    const filterByStatus =
      statusParam && VALID_SK_STATUSES.includes(statusParam);

    const [rows] = await db.query(
      `${LIST_SELECT}
       ${filterByStatus ? "WHERE sk.status = ?" : ""}
       ORDER BY sk.submitted_at DESC`,
      filterByStatus ? [statusParam] : [],
    );

    return res.json({ ok: true, data: rows });
  } catch (err) {
    next(err);
  }
};

exports.listSkForKaprodi = async (req, res, next) => {
  try {
    if (!req.user.hasRole("KAPRODI")) {
      return res.status(403).json({
        ok: false,
        message: "Hanya Kaprodi yang dapat mengakses fitur ini",
      });
    }

    const staffUsrId = await getStaffUsrId(req.user.id);
    if (!staffUsrId) {
      return res.status(400).json({ ok: false, message: "Dosen tidak valid" });
    }

    const programStudiIds = await getKaprodiProgramStudiIds(staffUsrId);
    if (programStudiIds.length === 0) {
      return res
        .status(403)
        .json({ ok: false, message: "Anda tidak terdaftar sebagai Kaprodi" });
    }

    const statusParam = req.query?.status;
    const filterByStatus =
      statusParam && VALID_SK_STATUSES.includes(statusParam);

    const [rows] = await db.query(
      `${LIST_SELECT}
       WHERE o.program_studi_id IN (?)
       ${filterByStatus ? "AND sk.status = ?" : ""}
       ORDER BY sk.submitted_at DESC`,
      filterByStatus ? [programStudiIds, statusParam] : [programStudiIds],
    );

    return res.json({ ok: true, data: rows });
  } catch (err) {
    next(err);
  }
};

// Every status by default (the Dekan dashboard counts total vs finished SKs); the Dokumen page
// filters to COMPLETED itself.
exports.listSkForDekan = async (req, res, next) => {
  try {
    if (!req.user.hasRole("DEKAN")) {
      return res
        .status(403)
        .json({ ok: false, message: "Hanya Dekan yang dapat mengakses fitur ini" });
    }

    const fakultasIds = await getDekanFakultasIds(req.user.id);
    if (fakultasIds.length === 0) {
      return res.status(403).json({
        ok: false,
        message: "Anda tidak terdaftar sebagai Dekan fakultas mana pun",
      });
    }

    const statusParam = req.query?.status;
    const filterByStatus =
      statusParam && VALID_SK_STATUSES.includes(statusParam);

    // The skripsi of an SK is the one created from the same outline: a student who restarted after
    // GAGAL has an older SK whose skripsi isn't their newest.
    const [rows] = await db.query(
      `SELECT
         sk.id,
         'SK_PENELITIAN' AS sumber,
         sk.jenis_sk,
         sk.outline_id,
         sk.status,
         sk.submitted_at,
         sk.completed_at,
         sk.created_at,
         m.nama AS nama_mahasiswa,
         o.judul AS judul_skripsi,
         ps.nama AS program_studi_nama,
         o.program_studi_id,
         (SELECT id FROM skripsi WHERE outline_id = sk.outline_id ORDER BY id DESC LIMIT 1) AS skripsi_id,
         EXISTS(
           SELECT 1 FROM pengajuan_sk_penelitian_files f
           WHERE f.pengajuan_sk_penelitian_id = sk.id AND f.file_type = 'SK_PENUNJUKAN_PEMBIMBING'
         ) AS has_sk_document,
         EXISTS(
           SELECT 1 FROM revisi_pasca_sidang rps
           JOIN sidang sd ON sd.id = rps.sidang_id
           JOIN skripsi s2 ON s2.id = sd.skripsi_id
           JOIN revisi_pasca_sidang_files rf ON rf.revisi_id = rps.id AND rf.file_type = 'HALAMAN_PENGESAHAN_DEKAN'
           WHERE sd.jenis = 'SKRIPSI' AND s2.outline_id = sk.outline_id
         ) AS has_halaman_pengesahan
       FROM pengajuan_sk_penelitian sk
       JOIN outline o ON o.id = sk.outline_id
       LEFT JOIN mahasiswa m ON m.npm = o.npm
       JOIN program_studi ps ON ps.id = o.program_studi_id
       WHERE ps.fakultas_id IN (?)
       ${filterByStatus ? "AND sk.status = ?" : ""}
       ORDER BY sk.submitted_at DESC`,
      filterByStatus ? [fakultasIds, statusParam] : [fakultasIds],
    );

    // SK Skripsi issued through the Seminar Bisnis Digital bridge are also signed by the Dekan.
    // Their file is downloaded from GET /sk-skripsi-lanjutan/:skripsiId/file (sumber tells them apart).
    if (!filterByStatus || statusParam === "COMPLETED") {
      const [lanjutanRows] = await db.query(
        `SELECT
           l.id,
           'SK_SKRIPSI_LANJUTAN' AS sumber,
           'SKRIPSI' AS jenis_sk,
           s.outline_id,
           'COMPLETED' AS status,
           l.forwarded_at AS submitted_at,
           l.completed_at,
           l.created_at,
           m.nama AS nama_mahasiswa,
           l.judul_skripsi,
           ps.nama AS program_studi_nama,
           s.program_studi_id,
           s.id AS skripsi_id,
           1 AS has_sk_document,
           EXISTS(
             SELECT 1 FROM revisi_pasca_sidang rps
             JOIN sidang sd ON sd.id = rps.sidang_id
             JOIN revisi_pasca_sidang_files rf ON rf.revisi_id = rps.id AND rf.file_type = 'HALAMAN_PENGESAHAN_DEKAN'
             WHERE sd.jenis = 'SKRIPSI' AND sd.skripsi_id = s.id
           ) AS has_halaman_pengesahan,
           (l.formulir_perubahan_judul_file_content IS NOT NULL) AS has_formulir_perubahan_judul
         FROM pengajuan_sk_skripsi_lanjutan l
         JOIN skripsi s ON s.id = l.skripsi_id
         JOIN mahasiswa m ON m.npm = s.npm
         JOIN program_studi ps ON ps.id = s.program_studi_id
         WHERE l.status = 'COMPLETED'
           AND ps.fakultas_id IN (?)`,
        [fakultasIds],
      );
      rows.push(...lanjutanRows);
      rows.sort(
        (a, b) =>
          new Date(b.submitted_at ?? 0).getTime() -
          new Date(a.submitted_at ?? 0).getTime(),
      );
    }

    return res.json({ ok: true, data: rows });
  } catch (err) {
    next(err);
  }
};
