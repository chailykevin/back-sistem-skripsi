const { mahasiswaAccountActive, signatureReader } = require("../utils/signature");
const {
  activeMahasiswaCheck,
  earlyWarnings,
  fieldsCheck,
  signaturesCheck,
} = require("../utils/documentChecks");
const { isSeminarTahap } = require("./topikSeminar.service");

// Everything the approved formulir prints, read with whatever queryable the caller has: the pool
// before the transaction (render), the connection inside it (fingerprint re-check). The two
// ditetapkan names come from the request's NIDNs, not from the row, which is only updated later.
async function loadFormulirInputs(
  queryable,
  id,
  { pembimbing1Nidn = null, pembimbing2Nidn = null },
  reader = signatureReader(queryable),
) {
  const [rows] = await queryable.query(
    `SELECT
       pj.npm, pj.status, pj.no_hp, pj.perlu_surat_pengantar, pj.nama_perusahaan,
       pj.alamat_perusahaan,
       pj.submitted_at,
       pj.pembimbing1_diajukan_nidn, pj.pembimbing2_diajukan_nidn,
       pj.syarat_transkrip, pj.syarat_ktm, pj.syarat_sks_min,
       pj.syarat_simulasi_bisnis, pj.syarat_nilai_d,
       m.nama AS nama_mahasiswa, m.sks AS mahasiswa_sks, m.tahap_tugas_akhir,
       ps.nama AS program_studi_nama, ps.kaprodi_staff_usr_id,
       o.judul AS judul_skripsi,
       d1.nama AS pembimbing1_diajukan_nama,
       d2.nama AS pembimbing2_diajukan_nama,
       ${reader.column("u_student.signature_image")} AS student_signature,
       staf.nama AS kaprodi_nama
     FROM pengajuan_disposisi_pembimbing pj
     JOIN mahasiswa m ON m.npm = pj.npm
     JOIN program_studi ps ON ps.id = pj.program_studi_id
     JOIN outline o ON o.id = pj.outline_id
     LEFT JOIN dosen d1 ON d1.nidn = pj.pembimbing1_diajukan_nidn
     LEFT JOIN dosen d2 ON d2.nidn = pj.pembimbing2_diajukan_nidn
     LEFT JOIN users u_student ON u_student.npm = pj.npm AND u_student.is_active = 1
     LEFT JOIN staf ON staf.usr_id = ps.kaprodi_staff_usr_id
     WHERE pj.id = ?
     LIMIT 1`,
    [id],
  );
  const rd = rows[0];
  if (!rd) {
    throw Object.assign(new Error("Pengajuan tidak ditemukan"), { statusCode: 404 });
  }
  rd.student_signature = reader.fromColumn(rd.student_signature);
  const [dosenRows] = await queryable.query(
    `SELECT nidn, nama FROM dosen WHERE nidn IN (?, ?)`,
    [pembimbing1Nidn, pembimbing2Nidn],
  );
  const namaByNidn = new Map(dosenRows.map((row) => [row.nidn, row.nama]));
  rd.pembimbing1_ditetapkan_nama = namaByNidn.get(pembimbing1Nidn) ?? null;
  rd.pembimbing2_ditetapkan_nama = namaByNidn.get(pembimbing2Nidn) ?? null;
  const kaprodiSignature = await reader.staff(rd.kaprodi_staff_usr_id);
  return { rd, kaprodiSignature };
}

// Everything the Formulir Pengajuan Disposisi Pembimbing (Form Pengajuan Topik Seminar for a Seminar
// Bisnis Digital student) needs before Kaprodi can approve. MAHASISWA fields are the ones the student
// can correct in a resubmit.
async function formulirChecks(queryable, { rd, kaprodiSignature }, { pembimbingDitetapkan = true } = {}) {
  const seminar = isSeminarTahap(rd.tahap_tugas_akhir);
  return [
    activeMahasiswaCheck({
      npm: rd.npm,
      nama: rd.nama_mahasiswa,
      active: await mahasiswaAccountActive(queryable, rd.npm),
    }),
    signaturesCheck([
      {
        role: "Mahasiswa",
        nama: rd.nama_mahasiswa,
        kind: "MAHASISWA",
        signatureImage: rd.student_signature,
      },
      { role: "Kaprodi", nama: rd.kaprodi_nama, kind: "KAPRODI", signatureImage: kaprodiSignature },
    ]),
    fieldsCheck(
      seminar ? "Form Pengajuan Topik Seminar" : "Formulir Pengajuan Disposisi Pembimbing",
      [
        { label: "NPM", value: rd.npm },
        { label: "Nama mahasiswa", value: rd.nama_mahasiswa },
        { label: "Program studi", value: rd.program_studi_nama },
        { label: "No HP", value: rd.no_hp, fixBy: "MAHASISWA" },
        { label: "Judul", value: rd.judul_skripsi },
        ...(seminar
          ? []
          : [
              { label: "SKS diperoleh", value: rd.mahasiswa_sks },
              {
                label: "Nama calon pembimbing 1 yang diajukan",
                value: rd.pembimbing1_diajukan_nama,
                fixBy: "MAHASISWA",
              },
              {
                label: "Nama calon pembimbing 2 yang diajukan",
                value: rd.pembimbing2_diajukan_nama,
                fixBy: "MAHASISWA",
              },
            ]),
        ...(pembimbingDitetapkan
          ? [
              { label: "Nama pembimbing 1 yang ditetapkan", value: rd.pembimbing1_ditetapkan_nama },
              { label: "Nama pembimbing 2 yang ditetapkan", value: rd.pembimbing2_ditetapkan_nama },
            ]
          : []),
        { label: "Nama Kaprodi", value: rd.kaprodi_nama },
        ...(rd.perlu_surat_pengantar
          ? [
              { label: "Nama perusahaan", value: rd.nama_perusahaan, fixBy: "MAHASISWA" },
              { label: "Alamat perusahaan", value: rd.alamat_perusahaan, fixBy: "MAHASISWA" },
            ]
          : []),
      ],
    ),
  ];
}

// What an approval would refuse for right now. The pembimbing are left out: Kaprodi picks them on the
// very page that shows this.
function formulirEarlyWarnings(queryable, id) {
  return earlyWarnings(async () => {
    const reader = signatureReader(queryable, { presenceOnly: true });
    const inputs = await loadFormulirInputs(queryable, id, {}, reader);
    return formulirChecks(queryable, inputs, { pembimbingDitetapkan: false });
  });
}

module.exports = { loadFormulirInputs, formulirChecks, formulirEarlyWarnings };
