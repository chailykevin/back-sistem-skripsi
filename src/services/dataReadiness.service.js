const db = require("../db");
const { JENIS } = require("./sidangScope.service");
const { previewNomorSk } = require("./skNumber.service");
const { findWindow } = require("./studentDashboard.service");
const { notEnded } = require("./akhiriSkripsi.service");
const { renderNormalizedSignature } = require("./shared/images");
const { findMissingFields } = require("../utils/documentFields");
const {
  findStaffDosen,
  getDosenSignature,
  getStaffSignature,
  hasSignature,
  signatureExistsSql,
} = require("../utils/signature");

// Admin "Cek kelengkapan data": finds the setup data the outline -> SK steps will refuse to continue
// without, before a student gets there. Read only. Every verdict uses the lookup the real step uses
// (getStaffSignature, hasSignature, renderNormalizedSignature, findMissingFields); anything else here
// only explains a verdict. When a step starts to require more setup data, add it here as well.
//
// A problem: { code, severity, title, detail, impact, fix, link, contact, message }
//   severity  BLOCKS_ALL (every student of the scope), BLOCKS_SOME (the students it concerns), CHECK
//             (nothing is blocked, but a document or form could be wrong)
//   link      the admin page that fixes it, or null
//   contact   { nama, role, email } of the person who has to act, or null; message is what to send them

// Approving a disposisi needs two different dosen from dosen_bimbing_prodi.
const MIN_PEMBIMBING = 2;

const LINK = {
  STAF: { href: "/admin/users/staf", label: "Buka Daftar Staf" },
  DOSEN: { href: "/admin/users/dosen", label: "Buka Daftar Dosen" },
  MAHASISWA: { href: "/admin/users/mahasiswa", label: "Buka Daftar Mahasiswa" },
  PEMBIMBING: { href: "/admin/dosen-bimbing-prodi", label: "Atur dosen pembimbing" },
  PERIODE: { href: "/admin/submission-window", label: "Atur tanggal pengajuan" },
};

const problem = (p) => ({ detail: null, link: null, contact: null, message: null, ...p });

const isSet = (value) => String(value ?? "").trim() !== "";

function signatureRequest(nama, email, { role, reason, action }) {
  return {
    contact: { nama, role, email: isSet(email) ? String(email).trim() : null },
    message: `Yth. ${nama},\n\n${reason} Tanda tangan ini dicetak pada dokumen skripsi mahasiswa, sehingga tanpa tanda tangan tersebut dokumennya tidak dapat dibuat.\n\nMohon ${action} tanda tangan Bapak/Ibu di SIMIKO.\n\nTerima kasih.`,
  };
}

// Same image on two active dosen: SIMIKO's data is wrong for at least one, and the documents would
// carry someone else's signature without anything failing.
async function loadSharedSignatures(queryable) {
  const [rows] = await queryable.query(
    `SELECT dsnId AS nidn, dsnNama AS nama, SHA1(dsnTtd) AS hash
     FROM widya_miko.m_dosen
     WHERE del = '0' AND dsnTtd IS NOT NULL AND dsnTtd <> ''`,
  );
  const byHash = new Map();
  for (const row of rows) byHash.set(row.hash, [...(byHash.get(row.hash) ?? []), row]);
  const others = new Map();
  for (const group of byHash.values()) {
    for (const { nidn } of group) {
      if (group.length > 1) others.set(nidn, group.filter((d) => d.nidn !== nidn).map((d) => d.nama));
    }
  }
  return others;
}

async function isReadable(signature) {
  try {
    await renderNormalizedSignature(signature);
    return true;
  } catch (err) {
    if (err.statusCode !== 400) throw err;
    return false;
  }
}

// The problems of one dosen signature record. `who` labels it, e.g. "Kaprodi".
async function dosenSignatureProblems(ctx, { who, nidn, nama, email, severity, impact }) {
  const signature = await getDosenSignature(ctx.queryable, nidn);
  const role = who[0].toUpperCase() + who.slice(1);
  if (!hasSignature(signature)) {
    return [
      problem({
        code: "TTD_BELUM_ADA",
        severity,
        title: `Tanda tangan ${who} belum tersimpan di SIMIKO`,
        impact,
        fix: "Minta yang bersangkutan menyimpan tanda tangannya di SIMIKO.",
        ...signatureRequest(nama, email, {
          role,
          reason: "Tanda tangan Bapak/Ibu belum tersimpan di SIMIKO.",
          action: "simpan",
        }),
      }),
    ];
  }
  if (!(await isReadable(signature))) {
    return [
      problem({
        code: "TTD_TIDAK_TERBACA",
        severity,
        title: `Tanda tangan ${who} tidak dapat dibaca sebagai gambar`,
        impact,
        fix: "Minta yang bersangkutan menyimpan ulang tanda tangannya di SIMIKO.",
        ...signatureRequest(nama, email, {
          role,
          reason: "Tanda tangan Bapak/Ibu di SIMIKO tidak dapat dibaca sebagai gambar.",
          action: "simpan ulang",
        }),
      }),
    ];
  }
  const sharedWith = ctx.sharedSignatures.get(nidn);
  if (sharedWith) {
    return [
      problem({
        code: "TTD_SAMA",
        severity: "CHECK",
        title: `Tanda tangan ${who} sama persis dengan milik dosen lain`,
        detail: `Gambar yang sama juga tersimpan untuk ${sharedWith.map((n) => `"${n}"`).join(" dan ")}.`,
        impact: "Dokumen tetap dibuat, tetapi bisa memuat tanda tangan orang lain.",
        fix: "Periksa di SIMIKO tanda tangan siapa yang benar, lalu minta dosen yang tanda tangannya keliru untuk menyimpannya ulang.",
      }),
    ];
  }
  return [];
}

// Kaprodi / Dekan. getStaffSignature decides; findStaffDosen tells why it found nothing.
async function staffSignatureProblems(ctx, { who, usrId, nama, impact }) {
  const severity = "BLOCKS_ALL";
  let found;
  try {
    found = hasSignature(await getStaffSignature(ctx.queryable, usrId));
  } catch (err) {
    if (err.statusCode !== 409) throw err;
    return [
      problem({
        code: "NAMA_GANDA",
        severity,
        title: `Ada beberapa dosen bernama sama dengan ${who} di SIMIKO`,
        detail: `Sistem tidak dapat menentukan tanda tangan mana yang milik ${nama}.`,
        impact,
        fix: "Minta admin SIMIKO menghapus atau membedakan data dosen yang ganda.",
      }),
    ];
  }

  const dosen = await findStaffDosen(ctx.queryable, usrId);
  const paired = dosen.find((d) => Number(d.same_name) === 1);
  const signatureOf = (d) =>
    dosenSignatureProblems(ctx, { who, nidn: d.nidn, nama, email: d.email, severity, impact });
  if (found || paired) return paired ? signatureOf(paired) : [];

  const mismatch = problem({
    code: "NAMA_TIDAK_COCOK",
    severity,
    title: `Nama ${who} tidak cocok dengan data dosen di SIMIKO`,
    detail: dosen.length
      ? `Data staf: "${ctx.simikoNama.get(usrId) ?? nama}". Data dosen: ${dosen.map((d) => `"${d.nama}"`).join(" atau ")}. Spasi dan tanda bacanya harus sama persis, huruf besar atau kecil tidak berpengaruh.`
      : `Tidak ada dosen aktif bernama "${ctx.simikoNama.get(usrId) ?? nama}".`,
    impact: `Tanda tangan ${who} tidak dapat ditemukan. ${impact}`,
    fix: "Minta admin SIMIKO menyamakan nama pada data staf dan data dosen.",
  });
  // Correcting the name is not enough when the record it then matches has no usable signature.
  return [mismatch, ...(dosen.length === 1 ? await signatureOf(dosen[0]) : [])];
}

async function activeStaffIds(queryable, roleCode) {
  const [rows] = await queryable.query(
    `SELECT DISTINCT u.staff_usr_id FROM users u
     JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1
     JOIN roles r ON r.id = ur.role_id AND r.is_active = 1 AND r.code = ?
     WHERE u.is_active = 1`,
    [roleCode],
  );
  return rows.map((r) => r.staff_usr_id);
}

async function checkGeneral(ctx) {
  const problems = [];
  if (ctx.activeStudents === 0) {
    problems.push(
      problem({
        code: "MAHASISWA_KOSONG",
        severity: "BLOCKS_ALL",
        title: "Belum ada mahasiswa aktif",
        impact: "Belum ada mahasiswa yang dapat masuk ke sistem.",
        fix: "Sinkronkan data mahasiswa dari SIMIKO.",
        link: LINK.MAHASISWA,
      }),
    );
  }
  if ((await activeStaffIds(ctx.queryable, "SEKRETARIAT")).length === 0) {
    problems.push(
      problem({
        code: "SEKRETARIAT_KOSONG",
        severity: "BLOCKS_ALL",
        title: "Belum ada akun Sekretariat yang aktif",
        impact: "SK Penulisan yang diajukan mahasiswa tidak dapat diverifikasi.",
        fix: "Sinkronkan data staf dari SIMIKO.",
        link: LINK.STAF,
      }),
    );
  }
  const window = await findWindow("outline_submission_period", null, ctx.now, ctx.queryable);
  if (!window) {
    problems.push(
      problem({
        code: "PERIODE_SK_TIDAK_ADA",
        severity: "BLOCKS_ALL",
        title: "Tidak ada periode pengajuan SK yang dibuka atau dijadwalkan",
        impact:
          "Mahasiswa tidak dapat mengajukan SK Penulisan. Outline, disposisi, dan konsultasi outline tetap dapat berjalan.",
        fix: "Buat periode pengajuan SK.",
        link: LINK.PERIODE,
      }),
    );
  }
  return {
    problems,
    periodeSk: window
      ? { status: window.isOpen ? "SEDANG_BUKA" : "BELUM_DIBUKA", openAt: window.openAt, closeAt: window.closeAt }
      : null,
  };
}

async function checkFakultas(ctx, f) {
  const impact = "Sekretariat tidak dapat memverifikasi SK Penulisan di fakultas ini.";
  const problems = [];
  if (!isSet(f.kode)) {
    problems.push(
      problem({
        code: "DATA_FAKULTAS_KOSONG",
        severity: "BLOCKS_ALL",
        title: "Kode fakultas belum diisi",
        impact,
        fix: "Data ini tidak dapat diisi dari halaman admin. Hubungi pengelola sistem.",
      }),
    );
  }
  if (!isSet(f.dekan_staff_usr_id) || !isSet(f.dekan_nama)) {
    problems.push(
      problem({
        code: "DEKAN_BELUM_ADA",
        severity: "BLOCKS_ALL",
        title: "Dekan belum ditetapkan",
        impact,
        fix: "Pastikan akun Dekan ada di SIMIKO, lalu sinkronkan data staf.",
        link: LINK.STAF,
      }),
    );
  } else {
    problems.push(
      ...(await staffSignatureProblems(ctx, {
        who: "Dekan",
        usrId: f.dekan_staff_usr_id,
        nama: f.dekan_nama,
        impact,
      })),
    );
  }
  return problems;
}

async function checkProdi(ctx, p) {
  const problems = [];
  const missing = findMissingFields([
    { label: "nama program studi", value: p.nama },
    { label: "kode program studi", value: p.kode },
    { label: "fakultas", value: p.fakultas_id },
  ]);
  if (missing.length) {
    problems.push(
      problem({
        code: "DATA_PRODI_KOSONG",
        severity: "BLOCKS_ALL",
        title: `Data program studi belum lengkap: ${missing.map((m) => m.label).join(", ")}`,
        // The kode and fakultas are first needed at SK VERIFY; the nama is on every document before it.
        impact: isSet(p.nama)
          ? "Sekretariat tidak dapat memverifikasi SK Penulisan di program studi ini."
          : "Dokumen untuk mahasiswa program studi ini, mulai dari formulir disposisi pembimbing, tidak dapat dibuat.",
        fix: "Data ini tidak dapat diisi dari halaman admin. Hubungi pengelola sistem.",
      }),
    );
  }
  if (!isSet(p.kaprodi_staff_usr_id) || !isSet(p.kaprodi_nama)) {
    problems.push(
      problem({
        code: "KAPRODI_BELUM_ADA",
        severity: "BLOCKS_ALL",
        title: "Kaprodi belum ditetapkan",
        impact: "Outline dan disposisi pembimbing tidak dapat ditinjau.",
        fix: "Pastikan akun Kaprodi ada di SIMIKO, lalu sinkronkan data staf.",
        link: LINK.STAF,
      }),
    );
  } else {
    if (!ctx.kaprodiAccounts.has(p.kaprodi_staff_usr_id)) {
      problems.push(
        problem({
          code: "AKUN_KAPRODI_TIDAK_AKTIF",
          severity: "BLOCKS_ALL",
          title: `Akun Kaprodi ${p.kaprodi_nama} tidak aktif`,
          impact: "Outline dan disposisi pembimbing tidak dapat ditinjau.",
          fix: "Pastikan akun Kaprodi masih aktif di SIMIKO, lalu sinkronkan data staf.",
          link: LINK.STAF,
        }),
      );
    }
    problems.push(
      ...(await staffSignatureProblems(ctx, {
        who: "Kaprodi",
        usrId: p.kaprodi_staff_usr_id,
        nama: p.kaprodi_nama,
        impact: "Kaprodi tidak dapat menyetujui disposisi pembimbing.",
      })),
    );
  }

  const eligible = ctx.pembimbing.filter((d) => d.eligibleProdiIds.has(p.id));
  const ready = eligible.filter((d) => !d.problems.some((x) => x.severity !== "CHECK"));
  if (ready.length < MIN_PEMBIMBING) {
    const enough = eligible.length >= MIN_PEMBIMBING;
    problems.push(
      problem({
        code: "PEMBIMBING_KURANG",
        severity: "BLOCKS_ALL",
        title: enough
          ? `Hanya ${ready.length} dari ${eligible.length} dosen pembimbing yang datanya lengkap`
          : eligible.length === 0
            ? "Belum ada dosen pembimbing"
            : `Baru ada ${eligible.length} dosen pembimbing`,
        detail: "Setiap mahasiswa membutuhkan dua pembimbing yang berbeda.",
        impact: enough
          ? "Konsultasi outline tidak dapat diselesaikan oleh pembimbing yang datanya belum lengkap."
          : "Kaprodi tidak dapat menyetujui disposisi pembimbing.",
        fix: enough
          ? "Lengkapi data dosen pada bagian Dosen pembimbing di bawah, atau tambahkan dosen lain."
          : "Tambahkan dosen pembimbing untuk program studi ini.",
        link: LINK.PEMBIMBING,
      }),
    );
  }
  return { problems, pembimbing: { total: eligible.length, siap: ready.length } };
}

// Dosen who can be picked as pembimbing, plus the ones already assigned to a student in this flow
// (Admin may have taken them off the list since).
async function loadPembimbing(ctx) {
  const { queryable } = ctx;
  const [eligible] = await queryable.query(`SELECT dosen_nidn AS nidn, program_studi_id FROM dosen_bimbing_prodi`);
  const byNidn = new Map();
  const entry = (nidn) => {
    if (!byNidn.has(nidn)) {
      byNidn.set(nidn, { nidn, eligibleProdiIds: new Set(), prodiIds: new Set(), mahasiswa: new Set() });
    }
    return byNidn.get(nidn);
  };
  for (const row of eligible) {
    entry(row.nidn).eligibleProdiIds.add(Number(row.program_studi_id));
    entry(row.nidn).prodiIds.add(Number(row.program_studi_id));
  }
  for (const o of ctx.inFlow) {
    for (const nidn of [o.pembimbing1_nidn, o.pembimbing2_nidn].filter(Boolean)) {
      entry(nidn).mahasiswa.add(o.npm);
      entry(nidn).prodiIds.add(Number(o.program_studi_id));
    }
  }
  if (byNidn.size === 0) return [];

  const [rows] = await queryable.query(
    `SELECT d.nidn, d.nama, d.email,
            EXISTS (SELECT 1 FROM users u
                    JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1
                    JOIN roles r ON r.id = ur.role_id AND r.is_active = 1 AND r.code = 'LECTURER'
                    WHERE u.nidn = d.nidn AND u.is_active = 1) AS account_active
     FROM dosen d WHERE d.nidn IN (?) ORDER BY d.nama ASC`,
    [[...byNidn.keys()]],
  );
  const result = [];
  for (const row of rows) {
    const dosen = { ...byNidn.get(row.nidn), nama: row.nama, email: row.email };
    const impact = "Konsultasi outline mahasiswa bimbingannya tidak dapat diselesaikan.";
    const severity = "BLOCKS_SOME";
    const problems = [];
    if (!isSet(row.nama)) {
      problems.push(
        problem({
          code: "NAMA_DOSEN_KOSONG",
          severity,
          title: "Nama dosen kosong",
          impact: "Dokumen mahasiswa bimbingannya tidak dapat dibuat.",
          fix: "Lengkapi nama dosen di SIMIKO, lalu sinkronkan data dosen.",
          link: LINK.DOSEN,
        }),
      );
    }
    if (!Number(row.account_active)) {
      problems.push(
        problem({
          code: "AKUN_DOSEN_TIDAK_AKTIF",
          severity,
          title: "Akun dosen tidak aktif",
          impact: "Dosen tidak dapat masuk untuk meninjau outline mahasiswa bimbingannya.",
          fix: "Pastikan dosen masih aktif di SIMIKO lalu sinkronkan data dosen, atau keluarkan dari daftar pembimbing.",
          link: LINK.DOSEN,
        }),
      );
    }
    problems.push(
      ...(await dosenSignatureProblems(ctx, {
        who: "dosen pembimbing",
        nidn: row.nidn,
        nama: row.nama,
        email: row.email,
        severity,
        impact,
      })),
    );
    result.push({ ...dosen, problems });
  }
  return result;
}

// Students between their outline and the SK (attempts ended, rejected or already holding an SK are out).
async function loadInFlow(queryable) {
  const [rows] = await queryable.query(
    `SELECT o.npm, o.program_studi_id, o.pembimbing1_nidn, o.pembimbing2_nidn, m.nama,
            (SELECT MAX(u.is_active) FROM users u WHERE u.npm = o.npm) AS is_active,
            EXISTS (SELECT 1 FROM users u
                    WHERE u.npm = o.npm AND ${signatureExistsSql("u.signature_image")}) AS has_signature
     FROM outline o
     JOIN mahasiswa m ON m.npm = o.npm
     LEFT JOIN pengajuan_sk_penelitian sk ON sk.outline_id = o.id
     WHERE o.status <> 'REJECTED' AND (sk.id IS NULL OR sk.status <> 'COMPLETED') AND ${notEnded("o")}
     ORDER BY m.nama ASC`,
  );
  return rows;
}

async function checkMahasiswa(ctx) {
  const byNpm = new Map();
  const add = (row, p) => {
    if (!byNpm.has(row.npm)) {
      byNpm.set(row.npm, {
        npm: row.npm,
        nama: row.nama,
        programStudi: ctx.prodiById.get(Number(row.program_studi_id))?.nama ?? null,
        problems: [],
      });
    }
    byNpm.get(row.npm).problems.push(p);
  };

  for (const row of ctx.inFlow) {
    if (!Number(row.is_active)) {
      add(
        row,
        problem({
          code: "MAHASISWA_TIDAK_AKTIF",
          severity: "BLOCKS_SOME",
          title: "Akun mahasiswa tidak aktif",
          detail: "Mata kuliah Skripsi atau Seminar tidak ada di KRS semester ini.",
          impact: "Mahasiswa tidak dapat masuk, dan dokumennya tidak dapat dibuat.",
          fix: "Minta mahasiswa memperbaiki KRS, lalu sinkronkan data mahasiswa.",
          link: LINK.MAHASISWA,
          contact: { nama: row.nama, role: "Mahasiswa", email: null },
          message: `Halo ${row.nama},\n\nAkun Sistem Skripsi Anda tidak aktif karena mata kuliah Skripsi atau Seminar tidak ada di KRS semester ini, sehingga proses skripsi Anda tidak dapat dilanjutkan.\n\nMohon perbaiki KRS Anda, lalu beri tahu admin agar akun Anda diaktifkan kembali.\n\nTerima kasih.`,
        }),
      );
    } else if (!Number(row.has_signature)) {
      add(
        row,
        problem({
          code: "TTD_MAHASISWA_BELUM_ADA",
          severity: "BLOCKS_SOME",
          title: "Tanda tangan mahasiswa belum tersimpan",
          impact: "Dokumen mahasiswa ini tidak dapat dibuat.",
          fix: "Minta mahasiswa menyimpan tanda tangannya di halaman profil.",
          contact: { nama: row.nama, role: "Mahasiswa", email: null },
          message: `Halo ${row.nama},\n\nTanda tangan Anda belum tersimpan di Sistem Skripsi, sehingga dokumen Anda tidak dapat dibuat.\n\nMohon unggah tanda tangan Anda di halaman Profil.\n\nTerima kasih.`,
        }),
      );
    }
  }

  // Without a tahap the system treats a Bisnis Digital student as a Skripsi student.
  const [tanpaTahap] = await ctx.queryable.query(
    `SELECT m.npm, m.nama, m.program_studi_id FROM mahasiswa m
     JOIN program_studi ps ON ps.id = m.program_studi_id AND ps.kode = 'BD'
     WHERE m.tahap_tugas_akhir IS NULL
       AND EXISTS (SELECT 1 FROM users u WHERE u.npm = m.npm AND u.is_active = 1)
     ORDER BY m.nama ASC`,
  );
  for (const row of tanpaTahap) {
    add(
      row,
      problem({
        code: "TAHAP_BELUM_DITENTUKAN",
        severity: "CHECK",
        title: "Tahap tugas akhir belum ditentukan",
        impact: "Mahasiswa akan mendapat formulir Skripsi, bukan Seminar Bisnis Digital.",
        fix: "Periksa mata kuliah di KRS mahasiswa, lalu sinkronkan data mahasiswa.",
        link: LINK.MAHASISWA,
      }),
    );
  }

  const mahasiswa = [...byNpm.values()];
  if (mahasiswa.length) {
    const [emails] = await ctx.queryable.query(
      `SELECT mhsUName AS npm, mhsEmail AS email FROM widya_miko.m_usermhs WHERE mhsUName IN (?) AND del = 0`,
      [mahasiswa.map((m) => m.npm)],
    );
    const emailByNpm = new Map(emails.map((r) => [r.npm, isSet(r.email) ? r.email.trim() : null]));
    for (const m of mahasiswa) {
      for (const p of m.problems) if (p.contact) p.contact.email = emailByNpm.get(m.npm) ?? null;
    }
  }
  return mahasiswa;
}

// The number Sekretariat's next SK this month will carry, so Admin can spot a missing starting number.
async function nextSkNumbers(ctx, p, f) {
  if (!isSet(p.kode) || !isSet(f?.kode)) return [];
  const jenis = p.kode === "BD" ? [JENIS.SEMINAR_BISNIS_DIGITAL, JENIS.SKRIPSI] : [JENIS.SKRIPSI];
  const numbers = [];
  for (const jenisSk of jenis) {
    numbers.push(
      await previewNomorSk(ctx.queryable, {
        programStudiId: p.id,
        jenisSk,
        fakultasKode: f.kode,
        prodiKode: p.kode,
        date: ctx.now,
      }),
    );
  }
  return numbers;
}

async function getDataReadiness(queryable = db) {
  const [fakultasRows] = await queryable.query(
    `SELECT f.id, f.nama, f.kode, f.dekan_staff_usr_id, s.nama AS dekan_nama
     FROM fakultas f LEFT JOIN staf s ON s.usr_id = f.dekan_staff_usr_id
     ORDER BY f.nama ASC`,
  );
  const [prodiRows] = await queryable.query(
    `SELECT ps.id, ps.nama, ps.kode, ps.fakultas_id, ps.kaprodi_staff_usr_id, s.nama AS kaprodi_nama,
            (SELECT COUNT(*) FROM mahasiswa m
             WHERE m.program_studi_id = ps.id
               AND EXISTS (SELECT 1 FROM users u WHERE u.npm = m.npm AND u.is_active = 1)) AS mahasiswa_aktif
     FROM program_studi ps LEFT JOIN staf s ON s.usr_id = ps.kaprodi_staff_usr_id
     ORDER BY ps.nama ASC`,
  );
  const prodiList = prodiRows.map((p) => ({ ...p, id: Number(p.id), mahasiswaAktif: Number(p.mahasiswa_aktif) }));
  const staffIds = [
    ...fakultasRows.map((f) => f.dekan_staff_usr_id),
    ...prodiList.map((p) => p.kaprodi_staff_usr_id),
  ].filter(isSet);
  const [simikoStaff] = staffIds.length
    ? await queryable.query(`SELECT usrId, usrNama FROM widya_miko.c_useradm WHERE usrId IN (?)`, [staffIds])
    : [[]];

  const ctx = {
    queryable,
    now: new Date(),
    activeStudents: prodiList.reduce((sum, p) => sum + p.mahasiswaAktif, 0),
    prodiById: new Map(prodiList.map((p) => [p.id, p])),
    simikoNama: new Map(simikoStaff.map((r) => [r.usrId, r.usrNama])),
    kaprodiAccounts: new Set(await activeStaffIds(queryable, "KAPRODI")),
    sharedSignatures: await loadSharedSignatures(queryable),
    inFlow: await loadInFlow(queryable),
  };
  ctx.pembimbing = await loadPembimbing(ctx);

  const umum = await checkGeneral(ctx);

  const describeProdi = async (p, f) => {
    const { problems, pembimbing } = await checkProdi(ctx, p);
    return {
      id: p.id,
      nama: p.nama,
      kode: p.kode,
      mahasiswaAktif: p.mahasiswaAktif,
      kaprodi: p.kaprodi_nama,
      pembimbing,
      nomorSkBerikutnya: p.mahasiswaAktif > 0 ? await nextSkNumbers(ctx, p, f) : [],
      problems,
    };
  };
  const fakultas = [];
  for (const f of fakultasRows) {
    const prodi = [];
    for (const p of prodiList.filter((x) => Number(x.fakultas_id) === Number(f.id))) {
      prodi.push(await describeProdi(p, f));
    }
    fakultas.push({
      id: Number(f.id),
      nama: f.nama,
      kode: f.kode,
      dekan: f.dekan_nama,
      mahasiswaAktif: prodi.reduce((sum, p) => sum + p.mahasiswaAktif, 0),
      problems: await checkFakultas(ctx, f),
      prodi,
    });
  }
  const tanpaFakultas = [];
  for (const p of prodiList.filter((x) => !fakultasRows.some((f) => Number(f.id) === Number(x.fakultas_id)))) {
    tanpaFakultas.push(await describeProdi(p, null));
  }

  const mahasiswa = await checkMahasiswa(ctx);
  const pembimbing = ctx.pembimbing
    .filter((d) => d.problems.length > 0)
    .map((d) => {
      const prodi = [...d.prodiIds].map((id) => ctx.prodiById.get(id)).filter(Boolean);
      return {
        nidn: d.nidn,
        nama: d.nama,
        programStudi: prodi.map((p) => p.nama),
        adaMahasiswaAktif: prodi.some((p) => p.mahasiswaAktif > 0),
        sedangDibimbing: d.mahasiswa.size,
        problems: d.problems,
      };
    });

  return {
    generatedAt: ctx.now,
    umum,
    fakultas,
    tanpaFakultas,
    pembimbing: { diperiksa: ctx.pembimbing.length, dosen: pembimbing },
    mahasiswa: { diperiksa: new Set(ctx.inFlow.map((r) => r.npm)).size, mahasiswa },
  };
}

module.exports = { getDataReadiness, MIN_PEMBIMBING };
