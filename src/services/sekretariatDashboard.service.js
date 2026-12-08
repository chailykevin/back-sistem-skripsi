const db = require("../db");
const { toIsoDate } = require("../utils/dates");
const { startOfDay, DAY_MS } = require("./kaprodiDashboard.service");
const { findWindow } = require("./studentDashboard.service");

const LIST_LIMIT = 5;
const SURAT_SOON_DAYS = 3;
const SEMINAR = "SEMINAR_BISNIS_DIGITAL";

function calendarDaysSince(value, today) {
  if (!value) return null;
  return Math.max(0, Math.round((today.getTime() - startOfDay(value).getTime()) / DAY_MS));
}

function isoOrNull(value) {
  return value ? new Date(value).toISOString() : null;
}

function byWaitingSince(a, b) {
  const ta = a.waitingSince ? new Date(a.waitingSince).getTime() : Infinity;
  const tb = b.waitingSince ? new Date(b.waitingSince).getTime() : Infinity;
  return ta - tb || a.key.localeCompare(b.key);
}

async function getPending() {
  const [[row]] = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM pengajuan_sk_penelitian WHERE status = 'SUBMITTED') AS skPenelitian,
       (SELECT COUNT(*) FROM pengajuan_sidang WHERE status = 'SUBMITTED') AS sidang,
       (SELECT COUNT(*) FROM pengajuan_sidang WHERE status = 'WAITING_FOR_SURAT') AS disposisiSidang,
       (SELECT COUNT(*) FROM pengajuan_sk_skripsi_lanjutan WHERE status = 'WAITING_SEKRETARIAT') AS skSkripsiLanjutan`,
  );
  const skPenelitian = Number(row.skPenelitian);
  const sidang = Number(row.sidang);
  const disposisiSidang = Number(row.disposisiSidang);
  const skSkripsiLanjutan = Number(row.skSkripsiLanjutan);
  return {
    skPenelitian,
    sidang,
    disposisiSidang,
    skSkripsiLanjutan,
    total: skPenelitian + sidang + disposisiSidang + skSkripsiLanjutan,
  };
}

async function getSkTasks(today) {
  // updated_at, not submitted_at: a resubmit after a revision only bumps updated_at, so
  // submitted_at would show the SK as waiting since its very first submission.
  const [firstRows] = await db.query(
    `SELECT sk.id, sk.outline_id, sk.jenis_sk, sk.updated_at AS waiting_since,
            o.npm, m.nama, m.tahap_tugas_akhir, ps.nama AS prodi
     FROM pengajuan_sk_penelitian sk
     JOIN outline o ON o.id = sk.outline_id
     JOIN mahasiswa m ON m.npm = o.npm
     LEFT JOIN program_studi ps ON ps.id = o.program_studi_id
     WHERE sk.status = 'SUBMITTED'
     ORDER BY sk.updated_at ASC, sk.id ASC
     LIMIT ${LIST_LIMIT}`,
  );
  const [bridgeRows] = await db.query(
    `SELECT l.id, l.skripsi_id, COALESCE(l.forwarded_at, l.created_at) AS waiting_since,
            s.npm, m.nama, ps.nama AS prodi
     FROM pengajuan_sk_skripsi_lanjutan l
     JOIN skripsi s ON s.id = l.skripsi_id
     JOIN mahasiswa m ON m.npm = s.npm
     LEFT JOIN program_studi ps ON ps.id = s.program_studi_id
     WHERE l.status = 'WAITING_SEKRETARIAT'
     ORDER BY COALESCE(l.forwarded_at, l.created_at) ASC, l.id ASC
     LIMIT ${LIST_LIMIT}`,
  );

  const first = firstRows.map((r) => ({
    key: `sk-${r.id}`,
    npm: r.npm,
    nama: r.nama,
    prodi: r.prodi,
    title: (r.jenis_sk ?? r.tahap_tugas_akhir) === SEMINAR ? "SK Penulisan Proposal" : "SK Penulisan Skripsi",
    cta: "Verifikasi",
    waitingSince: isoOrNull(r.waiting_since),
    days: calendarDaysSince(r.waiting_since, today),
    href: `/sekretariat/sk-penelitian/${r.outline_id}`,
  }));
  const bridge = bridgeRows.map((r) => ({
    key: `lanjutan-${r.id}`,
    npm: r.npm,
    nama: r.nama,
    prodi: r.prodi,
    title: "SK Penulisan Skripsi setelah seminar",
    cta: "Terbitkan SK",
    waitingSince: isoOrNull(r.waiting_since),
    days: calendarDaysSince(r.waiting_since, today),
    href: `/sekretariat/sk-skripsi-lanjutan/${r.skripsi_id}`,
  }));
  return [...first, ...bridge].sort(byWaitingSince).slice(0, LIST_LIMIT);
}

async function getSidangTasks(today) {
  const [rows] = await db.query(
    `SELECT p.id, p.skripsi_id, p.jenis, p.ujian_ke, p.submitted_at,
            s.npm, m.nama, prog.nama AS prodi
     FROM pengajuan_sidang p
     JOIN skripsi s ON s.id = p.skripsi_id
     JOIN mahasiswa m ON m.npm = s.npm
     LEFT JOIN program_studi prog ON prog.id = s.program_studi_id
     WHERE p.status = 'SUBMITTED'
     ORDER BY p.submitted_at ASC, p.id ASC
     LIMIT ${LIST_LIMIT}`,
  );
  return rows.map((r) => ({
    key: `sidang-${r.id}`,
    npm: r.npm,
    nama: r.nama,
    prodi: r.prodi,
    title: `${r.jenis === SEMINAR ? "Seminar Proposal" : "Sidang Skripsi"}${r.ujian_ke > 1 ? ` · Ujian ke-${r.ujian_ke}` : ""}`,
    cta: "Verifikasi",
    waitingSince: isoOrNull(r.submitted_at),
    days: calendarDaysSince(r.submitted_at, today),
    href: `/sekretariat/pengajuan-sidang/${r.skripsi_id}?jenis=${r.jenis}`,
  }));
}

async function getSurat(today) {
  const [rows] = await db.query(
    `SELECT p.id, p.skripsi_id, p.jenis, s.npm, m.nama, prog.nama AS prodi,
            DATE_FORMAT(k.tanggal_sidang, '%Y-%m-%d') AS tanggal,
            TIME_FORMAT(k.waktu_sidang, '%H:%i') AS waktu,
            k.tempat_sidang,
            d1.nama AS penguji1, d2.nama AS penguji2,
            b1.nama AS pembimbing1, b2.nama AS pembimbing2
     FROM pengajuan_sidang p
     JOIN pengajuan_sidang_kaprodi k ON k.pengajuan_sidang_id = p.id
     JOIN skripsi s ON s.id = p.skripsi_id
     JOIN mahasiswa m ON m.npm = s.npm
     LEFT JOIN program_studi prog ON prog.id = s.program_studi_id
     LEFT JOIN dosen d1 ON d1.nidn = k.penguji1_nidn
     LEFT JOIN dosen d2 ON d2.nidn = k.penguji2_nidn
     LEFT JOIN dosen b1 ON b1.nidn = s.pembimbing1_nidn
     LEFT JOIN dosen b2 ON b2.nidn = s.pembimbing2_nidn
     WHERE p.status = 'WAITING_FOR_SURAT'
     ORDER BY k.tanggal_sidang IS NULL, k.tanggal_sidang ASC, k.waktu_sidang ASC, p.id ASC
     LIMIT ${LIST_LIMIT}`,
  );
  return rows.map((r) => {
    let inDays = null;
    if (r.tanggal) {
      const [y, mo, d] = r.tanggal.split("-").map(Number);
      inDays = Math.round((new Date(y, mo - 1, d).getTime() - today.getTime()) / DAY_MS);
    }
    return {
      pengajuanSidangId: r.id,
      skripsiId: r.skripsi_id,
      jenis: r.jenis,
      npm: r.npm,
      nama: r.nama,
      prodi: r.prodi,
      tanggal: r.tanggal ?? null,
      inDays,
      waktu: r.waktu ?? null,
      tempat: r.tempat_sidang ?? null,
      penguji1: r.penguji1 ?? null,
      penguji2: r.penguji2 ?? null,
      pembimbing1: r.pembimbing1 ?? null,
      pembimbing2: r.pembimbing2 ?? null,
    };
  });
}

async function getWaitingAndDue(today) {
  const soonLimit = toIsoDate(new Date(today.getTime() + SURAT_SOON_DAYS * DAY_MS));
  const [[row]] = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM pengajuan_sidang p
          JOIN pengajuan_sidang_kaprodi k ON k.pengajuan_sidang_id = p.id
          WHERE p.status = 'WAITING_FOR_SURAT' AND k.tanggal_sidang <= ?) AS suratDueSoon,
       (SELECT COUNT(*) FROM pengajuan_sidang p
          JOIN pengajuan_sidang_kaprodi k ON k.pengajuan_sidang_id = p.id
          WHERE p.status = 'WAITING_FOR_SURAT' AND k.tanggal_sidang < ?) AS suratOverdue,
       (SELECT COUNT(*) FROM pengajuan_sidang WHERE status = 'WAITING_FOR_DISPOSISI') AS disposisiKaprodi,
       (SELECT COUNT(*) FROM pengajuan_sk_penelitian WHERE status = 'NEED_REVISION') AS revisiSk,
       (SELECT COUNT(*) FROM pengajuan_sidang WHERE status = 'NEED_REVISION') AS revisiSidang`,
    [soonLimit, toIsoDate(today)],
  );
  return {
    suratDueSoon: Number(row.suratDueSoon),
    suratOverdue: Number(row.suratOverdue),
    waiting: {
      disposisiKaprodi: Number(row.disposisiKaprodi),
      revisiSk: Number(row.revisiSk),
      revisiSidang: Number(row.revisiSidang),
    },
  };
}

const PERIOD_DEFS = [
  { key: "SK", label: "SK Penulisan", table: "outline_submission_period", jenis: null },
  { key: "SKRIPSI", label: "Sidang Skripsi", table: "sidang_submission_period", jenis: "SKRIPSI" },
  { key: SEMINAR, label: "Seminar Proposal", table: "sidang_submission_period", jenis: SEMINAR },
];

async function getPeriods(now, today) {
  const periods = [];
  for (const def of PERIOD_DEFS) {
    const w = await findWindow(def.table, def.jenis, now);
    const state = !w ? "NONE" : w.isOpen ? "OPEN" : "UPCOMING";
    // A window closing at 00:00 is still open the day before, so count to the last millisecond.
    const target = state === "OPEN" ? new Date(new Date(w.closeAt).getTime() - 1) : state === "UPCOMING" ? w.openAt : null;
    let lastClosedAt = null;
    if (state === "NONE") {
      const [[row]] = await db.query(
        `SELECT MAX(close_at) AS last_closed FROM ${def.table}
         WHERE close_at < CURRENT_TIMESTAMP ${def.jenis ? "AND jenis = ?" : ""}`,
        def.jenis ? [def.jenis] : [],
      );
      lastClosedAt = isoOrNull(row?.last_closed);
    }
    periods.push({
      key: def.key,
      label: def.label,
      state,
      openAt: w ? isoOrNull(w.openAt) : null,
      closeAt: w ? isoOrNull(w.closeAt) : null,
      lastClosedAt,
      inDays: target ? Math.round((startOfDay(target).getTime() - today.getTime()) / DAY_MS) : null,
    });
  }
  return periods;
}

const JADWAL_LIMIT = 20;
const TERTUNDA_LIMIT = 3;

const JADWAL_FROM = `FROM sidang sd
       JOIN pengajuan_sidang_kaprodi k ON k.pengajuan_sidang_id = sd.pengajuan_sidang_id
       JOIN skripsi s ON s.id = sd.skripsi_id
       JOIN mahasiswa m ON m.npm = s.npm
       LEFT JOIN program_studi ps ON ps.id = s.program_studi_id
       WHERE sd.status IN ('SCHEDULED', 'ONGOING')`;

const JADWAL_COLUMNS = `sd.id, sd.skripsi_id, sd.jenis, sd.status, s.npm, m.nama, ps.nama AS prodi,
              DATE_FORMAT(k.tanggal_sidang, '%Y-%m-%d') AS tanggal,
              TIME_FORMAT(k.waktu_sidang, '%H:%i') AS waktu, k.tempat_sidang`;

function mapJadwal(r, today) {
  let inDays = null;
  if (r.tanggal) {
    const [y, mo, d] = r.tanggal.split("-").map(Number);
    inDays = Math.round((new Date(y, mo - 1, d).getTime() - today.getTime()) / DAY_MS);
  }
  return {
    sidangId: r.id,
    skripsiId: r.skripsi_id,
    jenis: r.jenis,
    npm: r.npm,
    nama: r.nama,
    prodi: r.prodi ?? null,
    status: r.status,
    tanggal: r.tanggal ?? null,
    inDays,
    waktu: r.waktu ?? null,
    tempat: r.tempat_sidang ?? null,
  };
}

// jadwal is what is still ahead (ongoing first, then by date, undated last); tertunda is what
// should have happened already but was never started or closed, kept out so it can't crowd the rest.
async function getJadwal(today) {
  const todayIso = toIsoDate(today);
  const [rows] = await db.query(
    `SELECT ${JADWAL_COLUMNS}
     ${JADWAL_FROM} AND (k.tanggal_sidang IS NULL OR k.tanggal_sidang >= ?)
     ORDER BY CASE WHEN sd.status = 'ONGOING' THEN 0 WHEN k.tanggal_sidang IS NULL THEN 2 ELSE 1 END,
              k.tanggal_sidang ASC, k.waktu_sidang ASC, sd.id ASC
     LIMIT ${JADWAL_LIMIT}`,
    [todayIso],
  );
  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total ${JADWAL_FROM} AND (k.tanggal_sidang IS NULL OR k.tanggal_sidang >= ?)`,
    [todayIso],
  );
  const [lateRows] = await db.query(
    `SELECT ${JADWAL_COLUMNS}
     ${JADWAL_FROM} AND k.tanggal_sidang < ?
     ORDER BY k.tanggal_sidang DESC, k.waktu_sidang DESC, sd.id DESC
     LIMIT ${TERTUNDA_LIMIT}`,
    [todayIso],
  );
  const [[{ lateTotal }]] = await db.query(
    `SELECT COUNT(*) AS lateTotal ${JADWAL_FROM} AND k.tanggal_sidang < ?`,
    [todayIso],
  );
  return {
    jadwal: rows.map((r) => mapJadwal(r, today)),
    jadwalTotal: Number(total),
    tertunda: lateRows.map((r) => mapJadwal(r, today)),
    tertundaTotal: Number(lateTotal),
  };
}

async function getTerbit() {
  const [firstRows] = await db.query(
    `SELECT sk.id, sk.outline_id, sk.jenis_sk, sk.nomor_surat, sk.completed_at, o.npm, m.nama
     FROM pengajuan_sk_penelitian sk
     JOIN outline o ON o.id = sk.outline_id
     JOIN mahasiswa m ON m.npm = o.npm
     WHERE sk.status = 'COMPLETED' AND sk.nomor_surat IS NOT NULL
     ORDER BY sk.completed_at DESC, sk.id DESC
     LIMIT ${LIST_LIMIT}`,
  );
  const [bridgeRows] = await db.query(
    `SELECT l.id, l.skripsi_id, l.nomor_surat, l.completed_at, s.npm, m.nama
     FROM pengajuan_sk_skripsi_lanjutan l
     JOIN skripsi s ON s.id = l.skripsi_id
     JOIN mahasiswa m ON m.npm = s.npm
     WHERE l.status = 'COMPLETED'
     ORDER BY l.completed_at DESC, l.id DESC
     LIMIT ${LIST_LIMIT}`,
  );
  const first = firstRows.map((r) => ({
    key: `sk-${r.id}`,
    npm: r.npm,
    nama: r.nama,
    title: r.jenis_sk === SEMINAR ? "SK Penulisan Proposal" : "SK Penulisan Skripsi",
    nomorSurat: r.nomor_surat,
    tanggal: isoOrNull(r.completed_at),
    downloadPath: `/sk-penelitian/${r.outline_id}/files/SK_PENUNJUKAN_PEMBIMBING`,
  }));
  const bridge = bridgeRows.map((r) => ({
    key: `lanjutan-${r.id}`,
    npm: r.npm,
    nama: r.nama,
    title: "SK Penulisan Skripsi setelah seminar",
    nomorSurat: r.nomor_surat,
    tanggal: isoOrNull(r.completed_at),
    downloadPath: `/sk-skripsi-lanjutan/${r.skripsi_id}/file`,
  }));
  return [...first, ...bridge]
    .sort((a, b) => (b.tanggal ?? "").localeCompare(a.tanggal ?? "") || a.key.localeCompare(b.key))
    .slice(0, LIST_LIMIT);
}

async function getDashboard() {
  const now = new Date();
  const today = startOfDay(now);
  const pending = await getPending();
  const sk = await getSkTasks(today);
  const sidang = await getSidangTasks(today);
  const surat = await getSurat(today);
  const { suratDueSoon, suratOverdue, waiting } = await getWaitingAndDue(today);
  const periods = await getPeriods(now, today);
  const { jadwal, jadwalTotal, tertunda, tertundaTotal } = await getJadwal(today);
  const terbit = await getTerbit();
  return {
    generatedAt: now.toISOString(),
    pending,
    sk,
    sidang,
    surat,
    suratDueSoon,
    suratOverdue,
    waiting,
    periods,
    jadwal,
    jadwalTotal,
    tertunda,
    tertundaTotal,
    terbit,
  };
}

module.exports = { getPending, getDashboard };
