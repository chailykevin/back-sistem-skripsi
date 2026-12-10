const { BULAN_ROMAWI } = require("../utils/dates");
const { JENIS, requireJenis } = require("./sidangScope.service");

const KODE_SURAT_BY_JENIS = {
  [JENIS.SKRIPSI]: "Skep-Skripsi",
  [JENIS.SEMINAR_BISNIS_DIGITAL]: "Skep-BD701",
};

// How many SKs of this counter the system issued for a prodi in a month. Skep-Skripsi counts regular
// Skripsi SKs and the SK Skripsi issued through the Seminar bridge, so both share one sequence;
// Skep-BD701 counts Seminar SKs only. `lock` makes the counts locking reads (FOR SHARE) so, after
// the prodi row lock, they see numbers committed while we waited.
async function countIssuedSk(queryable, { programStudiId, jenisSk, year, month, lock = false }) {
  const forShare = lock ? "FOR SHARE" : "";
  const [[{ seq }]] = await queryable.query(
    `SELECT COUNT(*) AS seq
     FROM pengajuan_sk_penelitian psk
     JOIN outline o ON o.id = psk.outline_id
     WHERE o.program_studi_id = ?
       AND psk.jenis_sk = ?
       AND psk.nomor_surat IS NOT NULL
       AND YEAR(psk.completed_at) = ?
       AND MONTH(psk.completed_at) = ?
     ${forShare}`,
    [programStudiId, jenisSk, year, month],
  );
  let total = Number(seq);
  if (jenisSk === JENIS.SKRIPSI) {
    const [[{ seqLanjutan }]] = await queryable.query(
      `SELECT COUNT(*) AS seqLanjutan
       FROM pengajuan_sk_skripsi_lanjutan l
       JOIN skripsi s ON s.id = l.skripsi_id
       WHERE s.program_studi_id = ?
         AND l.nomor_surat IS NOT NULL
         AND YEAR(l.completed_at) = ?
         AND MONTH(l.completed_at) = ?
       ${forShare}`,
      [programStudiId, year, month],
    );
    total += Number(seqLanjutan);
  }
  return total;
}

// The month's first number (sk_nomor_awal, set by Admin for the launch month), 1 by default.
// `lock` for the same reason as countIssuedSk: a plain read would use the issuer's older snapshot
// and miss a starting number Admin saved while the issuer was rendering its other documents.
async function getNomorAwal(queryable, { programStudiId, jenisSk, year, month, lock = false }) {
  const forShare = lock ? "FOR SHARE" : "";
  const [[row]] = await queryable.query(
    `SELECT nomor_awal FROM sk_nomor_awal
     WHERE program_studi_id = ? AND tahun = ? AND bulan = ? AND jenis_sk = ?
     LIMIT 1
     ${forShare}`,
    [programStudiId, year, month, jenisSk],
  );
  return row ? Number(row.nomor_awal) : 1;
}

function formatNomorSk({ seq, fakultasKode, prodiKode, jenisSk, year, month }) {
  return `${String(seq).padStart(3, "0")}/${fakultasKode}/${prodiKode}/${KODE_SURAT_BY_JENIS[jenisSk]}/${BULAN_ROMAWI[month - 1]}/${year}`;
}

// Next SK Penunjukan Pembimbing number for a prodi this month:
// `{seq:03}/{fakultas.kode}/{program_studi.kode}/{Skep-Skripsi|Skep-BD701}/{bulan_romawi}/{tahun}`,
// seq = SKs issued this month + the month's starting number. Locking the prodi row serializes
// concurrent issuers; a plain count would use the transaction's older snapshot and hand out a
// duplicate number.
async function nextNomorSk(conn, { programStudiId, jenisSk, fakultasKode, prodiKode, date = new Date() }) {
  requireJenis(jenisSk);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;

  await conn.query(`SELECT id FROM program_studi WHERE id = ? FOR UPDATE`, [
    programStudiId,
  ]);
  const issued = await countIssuedSk(conn, { programStudiId, jenisSk, year, month, lock: true });
  const nomorAwal = await getNomorAwal(conn, { programStudiId, jenisSk, year, month, lock: true });

  return formatNomorSk({ seq: issued + nomorAwal, fakultasKode, prodiKode, jenisSk, year, month });
}

// The number nextNomorSk would give right now, without locking, for Sekretariat to check before
// issuing. Not a reservation: another SK issued first moves it on, which is why the issuing call
// compares it again under the lock (see expectedNomorSurat at SK VERIFY).
async function previewNomorSk(queryable, { programStudiId, jenisSk, fakultasKode, prodiKode, date = new Date() }) {
  requireJenis(jenisSk);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const issued = await countIssuedSk(queryable, { programStudiId, jenisSk, year, month });
  const nomorAwal = await getNomorAwal(queryable, { programStudiId, jenisSk, year, month });
  return formatNomorSk({ seq: issued + nomorAwal, fakultasKode, prodiKode, jenisSk, year, month });
}

// Sekretariat issues an SK with the number its page showed (previewNomorSk). If another SK took it
// meanwhile, or the month turned, refuse (409, the caller's transaction rolls back) so they see the
// new number before it is printed. No expected number (an older client) skips the check.
function assertExpectedNomorSk(expectedNomorSurat, nomorSurat) {
  if (expectedNomorSurat && expectedNomorSurat !== nomorSurat) {
    throw Object.assign(
      new Error(
        `Nomor SK berubah dari ${expectedNomorSurat} menjadi ${nomorSurat} karena ada SK lain yang diterbitkan lebih dulu. Periksa nomor baru, lalu terbitkan lagi.`,
      ),
      { statusCode: 409 },
    );
  }
}

// The request's expectedNomorSurat: { value } (null when absent) or { error } for a non-string.
function parseExpectedNomorSk(raw) {
  if (raw == null || raw === "") return { value: null };
  if (typeof raw !== "string") return { error: "expectedNomorSurat harus berupa teks" };
  return { value: raw };
}

module.exports = {
  assertExpectedNomorSk,
  parseExpectedNomorSk,
  KODE_SURAT_BY_JENIS,
  countIssuedSk,
  getNomorAwal,
  formatNomorSk,
  nextNomorSk,
  previewNomorSk,
};
