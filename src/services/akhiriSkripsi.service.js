const db = require("../db");
const { insertNotification } = require("../utils/notify");
const { formatTanggal } = require("../utils/dates");

// Kaprodi "Akhiri skripsi": ends a student's attempt (outline → SK → skripsi → sidang) so they can
// start over with a new outline. The attempt is identified by its outline (the only record that
// exists at every stage) and its end is a row in pengakhiran_skripsi; the attempt's own rows keep
// their statuses and are frozen by assertAttemptActive. See AKHIRI_SKRIPSI.md.

const SK_MASA_BERLAKU_BULAN = 18;
const SK_PERINGATAN_HARI = 60;

const ALASAN = ["DIBATALKAN", "SK_KEDALUWARSA"];
const ALASAN_LABEL = {
  DIBATALKAN: "Dibatalkan",
  SK_KEDALUWARSA: "SK kedaluwarsa",
};

const ENDED_MESSAGE = "Skripsi ini telah diakhiri oleh Kaprodi.";

function httpError(statusCode, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

// SQL fragments for "this attempt has not been ended". The skripsi variant matches by outline_id,
// so it holds even for a skripsi row whose pengakhiran row has no skripsi_id.
function notEnded(outlineAlias) {
  return `NOT EXISTS (SELECT 1 FROM pengakhiran_skripsi pk_ne WHERE pk_ne.outline_id = ${outlineAlias}.id)`;
}

function notEndedSkripsi(skripsiAlias) {
  return `NOT EXISTS (SELECT 1 FROM pengakhiran_skripsi pk_ne WHERE pk_ne.outline_id = ${skripsiAlias}.outline_id)`;
}

// Locks the attempt's outline row and refuses (409) if the attempt was ended. Call it as the first
// locking statement of a write transaction: every write on an attempt then takes the outline lock
// first, which also serialises it against the Akhiri action. Both reads are locking reads, so they
// see the latest committed data whatever snapshot the transaction already has. Returns the outline
// id, or null when the outline/skripsi doesn't exist (the caller answers its own 404).
// Snapshot trap of the { skripsiId } form: `FOR UPDATE OF o` reads skripsi without a lock, which
// fixes the transaction's snapshot before it waits for the outline, so later plain reads don't see
// what the request it waited for committed. Where a plain read must be fresh after the wait, resolve
// the outline before the transaction (attemptOutlineId) and pass { outlineId }.
async function assertAttemptActive(conn, { outlineId = null, skripsiId = null } = {}) {
  let id = outlineId ? Number(outlineId) : null;
  if (id) {
    const [[row]] = await conn.query(`SELECT id FROM outline WHERE id = ? FOR UPDATE`, [id]);
    if (!row) return null;
  } else if (skripsiId) {
    const [[row]] = await conn.query(
      `SELECT o.id FROM outline o JOIN skripsi sk ON sk.outline_id = o.id
       WHERE sk.id = ? FOR UPDATE OF o`,
      [skripsiId],
    );
    if (!row) return null;
    id = Number(row.id);
  } else {
    return null;
  }

  const [[ended]] = await conn.query(
    `SELECT id FROM pengakhiran_skripsi WHERE outline_id = ? FOR SHARE`,
    [id],
  );
  if (ended) throw httpError(409, ENDED_MESSAGE);
  return id;
}

// The outline of a skripsi (never changes). Read it before beginTransaction(), see assertAttemptActive.
async function attemptOutlineId(queryable, skripsiId) {
  const [[row]] = await queryable.query(`SELECT outline_id FROM skripsi WHERE id = ? LIMIT 1`, [skripsiId]);
  return row?.outline_id ?? null;
}

async function isAttemptEnded(queryable, { outlineId = null, skripsiId = null } = {}) {
  let rows = [];
  if (outlineId) {
    [rows] = await queryable.query(`SELECT 1 FROM pengakhiran_skripsi WHERE outline_id = ? LIMIT 1`, [outlineId]);
  } else if (skripsiId) {
    [rows] = await queryable.query(
      `SELECT 1 FROM pengakhiran_skripsi pk JOIN skripsi sk ON sk.outline_id = pk.outline_id
       WHERE sk.id = ? LIMIT 1`,
      [skripsiId],
    );
  }
  return rows.length > 0;
}

async function assertNotEnded(queryable, ids) {
  if (await isAttemptEnded(queryable, ids)) throw httpError(409, ENDED_MESSAGE);
}

function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getDate();
  result.setMonth(result.getMonth() + months);
  // 31 Agustus + 18 bulan would roll over into March; clamp to the month's last day instead.
  if (result.getDate() < day) result.setDate(0);
  return result;
}

// The SK in force runs 18 months from when it was issued (SK VERIFY generates
// SK_PENUNJUKAN_PEMBIMBING). A Bisnis Digital student who passed the Seminar has no deadline for
// their Skripsi, so no validity applies.
function getSkValidity(sk, { passedSeminar = false, now = new Date() } = {}) {
  if (passedSeminar || !sk || sk.status !== "COMPLETED" || !sk.completed_at) return null;
  const berlakuSampai = addMonths(sk.completed_at, SK_MASA_BERLAKU_BULAN);
  const sisaHari = Math.ceil((berlakuSampai.getTime() - now.getTime()) / 86400000);
  return {
    berlakuSampai,
    kedaluwarsa: sisaHari <= 0,
    segeraKedaluwarsa: sisaHari > 0 && sisaHari <= SK_PERINGATAN_HARI,
    sisaHari,
  };
}

// With lock, the outline FOR UPDATE is the transaction's first statement, so the plain reads after it
// see everything committed before the lock. The pengakhiran read is deliberately not FOR SHARE: on a
// missing row that takes a gap lock, and two concurrent endAttempt INSERTs into the same gap deadlock.
async function loadAttempt(queryable, outlineId, { lock = false } = {}) {
  const [[outline]] = await queryable.query(
    `SELECT o.id, o.npm, o.status, o.judul, o.program_studi_id,
            o.pembimbing1_nidn, o.pembimbing2_nidn,
            m.nama AS nama_mahasiswa,
            COALESCE((SELECT MAX(u.is_active) FROM users u WHERE u.npm = o.npm), 1) AS is_active
     FROM outline o
     LEFT JOIN mahasiswa m ON m.npm = o.npm
     WHERE o.id = ?${lock ? " FOR UPDATE OF o" : ""}`,
    [outlineId],
  );
  if (!outline) return null;

  const [[ended]] = await queryable.query(
    `SELECT id, alasan, catatan, created_at FROM pengakhiran_skripsi WHERE outline_id = ?`,
    [outlineId],
  );
  const [[skripsi]] = await queryable.query(
    `SELECT id, status, jalur, judul, pembimbing1_nidn, pembimbing2_nidn
     FROM skripsi WHERE outline_id = ? LIMIT 1`,
    [outlineId],
  );
  const [[disposisi]] = await queryable.query(
    `SELECT status FROM pengajuan_disposisi_pembimbing WHERE outline_id = ? ORDER BY id DESC LIMIT 1`,
    [outlineId],
  );
  const [[kartuOutline]] = await queryable.query(
    `SELECT is_completed FROM kartu_konsultasi_outline WHERE outline_id = ? LIMIT 1`,
    [outlineId],
  );
  const [[sk]] = await queryable.query(
    `SELECT id, status, completed_at FROM pengajuan_sk_penelitian WHERE outline_id = ? ORDER BY id DESC LIMIT 1`,
    [outlineId],
  );

  let sidangRows = [];
  let pengajuanRows = [];
  let lanjutan = null;
  let kartuSkripsi = null;
  let revisiRows = [];
  if (skripsi) {
    [sidangRows] = await queryable.query(
      `SELECT s.id, s.jenis, s.status, s.hasil_sidang, s.pengajuan_sidang_id,
              psk.penguji1_nidn, psk.penguji2_nidn
       FROM sidang s
       LEFT JOIN pengajuan_sidang_kaprodi psk ON psk.pengajuan_sidang_id = s.pengajuan_sidang_id
       WHERE s.skripsi_id = ?
       ORDER BY s.id ASC`,
      [skripsi.id],
    );
    [pengajuanRows] = await queryable.query(
      `SELECT ps.id, ps.jenis, ps.status, ps.ujian_ke, psk.status AS kaprodi_status
       FROM pengajuan_sidang ps
       LEFT JOIN pengajuan_sidang_kaprodi psk ON psk.pengajuan_sidang_id = ps.id
       WHERE ps.skripsi_id = ?
       ORDER BY ps.id ASC`,
      [skripsi.id],
    );
    [[lanjutan]] = await queryable.query(
      `SELECT status FROM pengajuan_sk_skripsi_lanjutan WHERE skripsi_id = ? LIMIT 1`,
      [skripsi.id],
    );
    [[kartuSkripsi]] = await queryable.query(
      `SELECT is_completed FROM kartu_konsultasi_skripsi WHERE skripsi_id = ? LIMIT 1`,
      [skripsi.id],
    );
    [revisiRows] = await queryable.query(
      `SELECT r.is_completed, s.jenis
       FROM revisi_pasca_sidang r JOIN sidang s ON s.id = r.sidang_id
       WHERE s.skripsi_id = ?`,
      [skripsi.id],
    );
  }

  return {
    outline,
    ended: ended ?? null,
    skripsi: skripsi ?? null,
    disposisi: disposisi ?? null,
    kartuOutline: kartuOutline ?? null,
    sk: sk ?? null,
    sidangRows,
    pengajuanRows,
    lanjutan: lanjutan ?? null,
    kartuSkripsi: kartuSkripsi ?? null,
    revisiRows,
  };
}

function blocked(code, message) {
  return { allowed: false, reasons: [], blockedBy: { code, message } };
}

// Decided 2026-12-09: from outline ACCEPTED; never during a scheduled/ongoing sidang, never after a
// Sidang Skripsi LULUS, never while something waits on Sekretariat (Sekretariat always works through
// its queue, and it keeps Sekretariat's endpoints free of guards); a Bisnis Digital student who passed
// the Seminar only when inactive and only as DIBATALKAN.
function evaluate(attempt, now = new Date()) {
  const { outline, ended, skripsi, sk, sidangRows, pengajuanRows, lanjutan } = attempt;
  const passedSeminar = sidangRows.some(
    (s) => s.jenis === "SEMINAR_BISNIS_DIGITAL" && s.hasil_sidang === "JUDUL_DITERIMA",
  );
  const skValidity = getSkValidity(sk, { passedSeminar, now });
  const base = { passedSeminar, skValidity };

  if (ended) return { ...base, ...blocked("SUDAH_DIAKHIRI", "Skripsi ini sudah diakhiri.") };
  if (outline.status !== "ACCEPTED") {
    return {
      ...base,
      ...blocked(
        "OUTLINE_BELUM_DITERIMA",
        "Outline belum diterima. Gunakan review outline untuk menolak atau meminta revisi.",
      ),
    };
  }
  if (skripsi?.status === "GAGAL") {
    return {
      ...base,
      ...blocked("SUDAH_GAGAL", "Skripsi ini sudah dinyatakan gagal; mahasiswa dapat mengajukan outline baru."),
    };
  }
  if (sidangRows.some((s) => s.jenis === "SKRIPSI" && s.hasil_sidang === "LULUS")) {
    return {
      ...base,
      ...blocked("SUDAH_LULUS", "Skripsi tidak dapat diakhiri setelah mahasiswa dinyatakan lulus sidang."),
    };
  }
  if (sidangRows.some((s) => s.status === "SCHEDULED" || s.status === "ONGOING")) {
    return {
      ...base,
      ...blocked(
        "SIDANG_BERJALAN",
        "Sidang sudah dijadwalkan atau sedang berlangsung. Skripsi dapat diakhiri setelah ada keputusan sidang.",
      ),
    };
  }

  const sekretariatWait = (() => {
    if (sk?.status === "SUBMITTED") return "memverifikasi SK Penulisan";
    if (pengajuanRows.some((p) => p.status === "SUBMITTED")) return "memverifikasi pengajuan sidang";
    if (pengajuanRows.some((p) => p.status === "WAITING_FOR_SURAT")) return "membuat Surat Undangan sidang";
    if (lanjutan?.status === "WAITING_SEKRETARIAT") return "menerbitkan SK Penulisan Skripsi";
    return null;
  })();
  if (sekretariatWait) {
    return {
      ...base,
      ...blocked(
        "MENUNGGU_SEKRETARIAT",
        `Menunggu Sekretariat ${sekretariatWait}; coba lagi setelahnya.`,
      ),
    };
  }

  if (passedSeminar) {
    if (Number(outline.is_active) !== 0) {
      return {
        ...base,
        ...blocked(
          "MAHASISWA_AKTIF",
          "Mahasiswa Bisnis Digital yang sudah lulus Seminar Proposal hanya dapat diakhiri bila tidak aktif.",
        ),
      };
    }
    return { ...base, allowed: true, reasons: ["DIBATALKAN"], blockedBy: null };
  }

  const reasons = ["DIBATALKAN"];
  if (skValidity?.kedaluwarsa) reasons.push("SK_KEDALUWARSA");
  return { ...base, allowed: true, reasons, blockedBy: null };
}

const PENGAJUAN_SIDANG_LABEL = {
  DRAFT: "draf",
  NEED_REVISION: "perlu revisi",
  WAITING_FOR_DISPOSISI: "menunggu disposisi Kaprodi",
};

// What is in progress and will freeze, for the confirmation dialog.
function describeInFlight(attempt) {
  const { disposisi, kartuOutline, sk, kartuSkripsi, pengajuanRows, revisiRows, lanjutan } = attempt;
  const items = [];
  if (!disposisi) items.push("Pengajuan disposisi pembimbing belum diajukan");
  else if (disposisi.status === "SUBMITTED") items.push("Pengajuan disposisi pembimbing menunggu review Kaprodi");
  else if (disposisi.status === "NEED_REVISION") items.push("Pengajuan disposisi pembimbing perlu revisi");
  if (kartuOutline && !Number(kartuOutline.is_completed)) items.push("Konsultasi outline sedang berjalan");
  if (sk?.status === "DRAFT") items.push("SK Penulisan masih draf");
  if (sk?.status === "NEED_REVISION") items.push("SK Penulisan perlu revisi");
  if (kartuSkripsi && !Number(kartuSkripsi.is_completed)) items.push("Konsultasi skripsi sedang berjalan");
  if (lanjutan?.status === "WAITING_KAPRODI") items.push("SK Penulisan Skripsi menunggu diteruskan Kaprodi");
  for (const p of pengajuanRows) {
    const label = PENGAJUAN_SIDANG_LABEL[p.status];
    if (!label) continue;
    const nama = p.jenis === "SEMINAR_BISNIS_DIGITAL" ? "Pengajuan seminar proposal" : "Pengajuan sidang";
    const ke = Number(p.ujian_ke) > 1 ? ` (ujian ke-${p.ujian_ke})` : "";
    items.push(`${nama}${ke} ${label}`);
  }
  if (revisiRows.some((r) => !Number(r.is_completed))) items.push("Revisi pasca sidang sedang berjalan");
  return items;
}

// Student, both pembimbing (skripsi first, else the outline's after disposisi approval), and the
// penguji of the previous Sidang Skripsi when an ujian ulang pengajuan is waiting. Sekretariat is
// never notified: nothing can be waiting on them when an attempt ends.
async function resolveRecipients(queryable, attempt) {
  const { outline, skripsi, sidangRows, pengajuanRows } = attempt;
  const pembimbing = [
    ["PEMBIMBING_1", skripsi?.pembimbing1_nidn ?? outline.pembimbing1_nidn],
    ["PEMBIMBING_2", skripsi?.pembimbing2_nidn ?? outline.pembimbing2_nidn],
  ];
  const ujianUlangWaiting = pengajuanRows.some(
    (p) => p.jenis === "SKRIPSI" && Number(p.ujian_ke) > 1 && p.status !== "COMPLETED",
  );
  const lastSkripsiSidang = [...sidangRows].reverse().find((s) => s.jenis === "SKRIPSI");
  const penguji = ujianUlangWaiting && lastSkripsiSidang
    ? [
        ["PENGUJI_1", lastSkripsiSidang.penguji1_nidn],
        ["PENGUJI_2", lastSkripsiSidang.penguji2_nidn],
      ]
    : [];

  const dosen = [];
  const seen = new Set();
  for (const [role, nidn] of [...pembimbing, ...penguji]) {
    if (!nidn) continue;
    const [[row]] = await queryable.query(
      `SELECT d.nama,
              (SELECT u.id FROM users u WHERE u.nidn = d.nidn AND u.is_active = 1 ORDER BY u.id ASC LIMIT 1) AS user_id
       FROM dosen d WHERE d.nidn = ?`,
      [nidn],
    );
    dosen.push({ role, nidn, nama: row?.nama ?? nidn, userId: seen.has(nidn) ? null : row?.user_id ?? null });
    seen.add(nidn);
  }

  const [[student]] = await queryable.query(
    `SELECT id FROM users WHERE npm = ? AND is_active = 1 LIMIT 1`,
    [outline.npm],
  );
  return { studentUserId: student?.id ?? null, dosen };
}

const ROLE_LABEL = {
  PEMBIMBING_1: "Pembimbing 1",
  PEMBIMBING_2: "Pembimbing 2",
  PENGUJI_1: "Penguji 1",
  PENGUJI_2: "Penguji 2",
};

async function getPreview(outlineId, now = new Date()) {
  const attempt = await loadAttempt(db, outlineId);
  if (!attempt) return null;
  const eligibility = evaluate(attempt, now);
  const recipients = await resolveRecipients(db, attempt);
  const { outline, skripsi, sk } = attempt;
  return {
    outlineId: Number(outline.id),
    skripsiId: skripsi ? Number(skripsi.id) : null,
    programStudiId: outline.program_studi_id,
    mahasiswa: {
      npm: outline.npm,
      nama: outline.nama_mahasiswa,
      isActive: Number(outline.is_active) !== 0,
    },
    judul: skripsi?.judul ?? outline.judul,
    jalur: skripsi?.jalur ?? null,
    allowed: eligibility.allowed,
    blockedBy: eligibility.blockedBy,
    reasons: eligibility.reasons,
    passedSeminar: eligibility.passedSeminar,
    sk: sk
      ? {
          status: sk.status,
          terbitAt: sk.completed_at,
          berlakuSampai: eligibility.skValidity?.berlakuSampai ?? null,
          kedaluwarsa: eligibility.skValidity?.kedaluwarsa ?? false,
          segeraKedaluwarsa: eligibility.skValidity?.segeraKedaluwarsa ?? false,
        }
      : null,
    inFlight: describeInFlight(attempt),
    notify: [
      { role: "MAHASISWA", label: "Mahasiswa", nama: outline.nama_mahasiswa },
      ...recipients.dosen.map((d) => ({ role: d.role, label: ROLE_LABEL[d.role], nama: d.nama })),
    ],
    ended: attempt.ended
      ? {
          alasan: attempt.ended.alasan,
          catatan: attempt.ended.catatan,
          at: attempt.ended.created_at,
        }
      : null,
  };
}

// Runs inside the caller's transaction (conn). Locks the outline first, re-checks eligibility under
// the lock, records the end and notifies. No other row changes.
async function endAttempt(conn, { outlineId, userId, alasan, catatan, now = new Date() }) {
  const attempt = await loadAttempt(conn, outlineId, { lock: true });
  if (!attempt) throw httpError(404, "Outline tidak ditemukan.");

  const eligibility = evaluate(attempt, now);
  if (!eligibility.allowed) {
    throw httpError(409, eligibility.blockedBy.message, { code: eligibility.blockedBy.code });
  }
  if (!eligibility.reasons.includes(alasan)) {
    throw httpError(400, "Alasan tidak tersedia untuk skripsi ini.");
  }

  const { outline, skripsi } = attempt;
  const [insert] = await conn.query(
    `INSERT INTO pengakhiran_skripsi (outline_id, skripsi_id, alasan, catatan, diakhiri_oleh_user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [outline.id, skripsi?.id ?? null, alasan, catatan, userId, now],
  );

  const recipients = await resolveRecipients(conn, attempt);
  const label = ALASAN_LABEL[alasan];
  await insertNotification(
    conn,
    recipients.studentUserId,
    "SKRIPSI_DIAKHIRI",
    `Skripsi Anda telah diakhiri oleh Kaprodi pada ${formatTanggal(now)} (${label}). Silakan ajukan outline baru.`,
    "/student/pengajuan-outline",
  );
  for (const d of recipients.dosen) {
    await insertNotification(
      conn,
      d.userId,
      "SKRIPSI_DIAKHIRI",
      `Skripsi mahasiswa ${outline.nama_mahasiswa} (${outline.npm}) telah diakhiri oleh Kaprodi (${label}).`,
      "/pembimbing",
    );
  }

  return { id: insert.insertId, outlineId: Number(outline.id), alasan, at: now };
}

module.exports = {
  ALASAN,
  ALASAN_LABEL,
  ENDED_MESSAGE,
  SK_MASA_BERLAKU_BULAN,
  SK_PERINGATAN_HARI,
  notEnded,
  notEndedSkripsi,
  assertAttemptActive,
  attemptOutlineId,
  isAttemptEnded,
  assertNotEnded,
  getSkValidity,
  loadAttempt,
  evaluate,
  getPreview,
  endAttempt,
};
