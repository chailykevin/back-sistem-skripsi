// Tests GET /kelengkapan-data (Admin "Cek kelengkapan data"). Nothing is kept: every breakage happens
// in a transaction that is rolled back, and widya_miko is never written (its answers are faked when a
// case is missing from the dev data). No backup needed. See README.md.
//   node scripts/e2e/data-readiness.e2e.js
const path = require("path");
const ROOT = path.resolve(__dirname, "../..");
require("dotenv").config({ path: ROOT + "/.env", quiet: true });
const jwt = require("jsonwebtoken");
const db = require(ROOT + "/src/db");
const app = require(ROOT + "/src/app");
const { getDataReadiness } = require(ROOT + "/src/services/dataReadiness.service");
const { getStaffSignature, hasSignature } = require(ROOT + "/src/utils/signature");

let pass = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else failures.push(`${name} :: ${JSON.stringify(detail) ?? ""}`);
  console.log(`  ${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : `  ${JSON.stringify(detail) ?? ""}`}`);
}
const section = (t) => console.log(`\n== ${t}`);

// "where:code" for every problem, e.g. "prodi INF:TTD_BELUM_ADA".
function codes(data) {
  const out = [];
  const add = (where, problems) => problems.forEach((p) => out.push(`${where}:${p.code}`));
  add("umum", data.umum.problems);
  for (const f of data.fakultas) {
    add(`fakultas ${f.id}`, f.problems);
    for (const p of f.prodi) add(`prodi ${p.id}`, p.problems);
  }
  for (const p of data.tanpaFakultas) add(`prodi ${p.id}`, p.problems);
  for (const d of data.pembimbing.dosen) add(`dosen ${d.nidn}`, d.problems);
  for (const m of data.mahasiswa.mahasiswa) add(`mhs ${m.npm}`, m.problems);
  return out.sort();
}
const allProblems = (data) => [
  ...data.umum.problems,
  ...data.fakultas.flatMap((f) => [...f.problems, ...f.prodi.flatMap((p) => p.problems)]),
  ...data.tanpaFakultas.flatMap((p) => p.problems),
  ...data.pembimbing.dosen.flatMap((d) => d.problems),
  ...data.mahasiswa.mahasiswa.flatMap((m) => m.problems),
];
const diff = (after, before) => ({
  added: after.filter((c) => !before.includes(c)),
  removed: before.filter((c) => !after.includes(c)),
});

async function run() {
  const one = async (sql, params) => (await db.query(sql, params))[0][0] ?? null;
  const baseline = await getDataReadiness();
  const base = codes(baseline);
  console.log("baseline:", base.join(", ") || "no problems");

  const INF = await one(`SELECT * FROM program_studi WHERE kode = 'INF'`);
  const BD = await one(`SELECT * FROM program_studi WHERE kode = 'BD'`);
  const eligible = baseline.fakultas.flatMap((f) => f.prodi).find((p) => p.id === Number(INF.id)).pembimbing;
  if (!INF || !BD || eligible.siap < 2) throw new Error("fixtures missing: INF, BD and 2 ready pembimbing for INF");
  const inf = `prodi ${INF.id}`;
  const fti = `fakultas ${INF.fakultas_id}`;

  // Breaks data in a transaction, runs the check on it, rolls back.
  async function broken(statements, { fake } = {}) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      for (const [sql, params] of statements) await conn.query(sql, params);
      const queryable = {
        query: async (sql, params) => fake?.(sql, params) ?? conn.query(sql, params),
      };
      return await getDataReadiness(queryable);
    } finally {
      await conn.rollback();
      conn.release();
    }
  }
  async function reports(name, statements, expected, options) {
    const data = await broken(statements, options);
    const { added } = diff(codes(data), base);
    const missing = expected.filter((c) => !added.includes(c));
    const extra = added.filter((c) => !expected.includes(c));
    check(name, missing.length === 0 && extra.length === 0, { missing, extra });
    return data;
  }

  section("access");
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const get = async (userId, roles) => {
    const headers = userId
      ? { Authorization: `Bearer ${jwt.sign({ sub: String(userId), roles, userType: null }, process.env.JWT_SECRET, { expiresIn: "5m" })}` }
      : {};
    const res = await fetch(`http://127.0.0.1:${server.address().port}/kelengkapan-data`, { headers });
    return { status: res.status, body: await res.json() };
  };
  const userWith = async (role) =>
    (await one(
      `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1
       JOIN roles r ON r.id = ur.role_id AND r.code = ? WHERE u.is_active = 1 LIMIT 1`,
      [role],
    )).id;
  check("no token -> 401", (await get()).status === 401);
  for (const role of ["STUDENT", "LECTURER", "KAPRODI", "SEKRETARIAT", "DEKAN"]) {
    const res = await get(await userWith(role), [role]);
    check(`${role} -> 403 without data`, res.status === 403 && res.body.data === undefined, res);
  }
  const ok = await get(await userWith("ADMIN"), ["ADMIN"]);
  server.close();
  check("ADMIN -> 200 with the same problems", ok.status === 200 && codes(ok.body.data).join() === base.join(), ok.status);
  check("no signature content in the response", !/data:image|iVBORw0KGgo|\/9j\/4AA|signature_image|dsnTtd/.test(JSON.stringify(ok.body)));
  check(
    "every problem says what it blocks and how to fix it",
    allProblems(ok.body.data).every(
      (p) => p.title && p.impact && p.fix && ["BLOCKS_ALL", "BLOCKS_SOME", "CHECK"].includes(p.severity) && Boolean(p.contact) === Boolean(p.message),
    ),
  );

  section("the verdict on every Kaprodi and Dekan agrees with getStaffSignature");
  const STAFF_CODES = ["TTD_BELUM_ADA", "NAMA_TIDAK_COCOK", "NAMA_GANDA"];
  const [staff] = await db.query(
    `SELECT CONCAT('prodi ', id) scope, kaprodi_staff_usr_id usr FROM program_studi WHERE kaprodi_staff_usr_id IS NOT NULL
     UNION ALL SELECT CONCAT('fakultas ', id), dekan_staff_usr_id FROM fakultas WHERE dekan_staff_usr_id IS NOT NULL`,
  );
  for (const { scope, usr } of staff) {
    const usable = await getStaffSignature(db, usr).then(hasSignature, () => false);
    const reported = base.some((c) => STAFF_CODES.some((code) => c === `${scope}:${code}`));
    check(`${scope}: ${usable ? "signature found, nothing reported" : "no signature, reported"}`, usable !== reported, { usable, reported });
  }

  section("umum");
  const noWindow = await reports(
    "every SK period over -> PERIODE_SK_TIDAK_ADA",
    [[`UPDATE outline_submission_period SET open_at = '2020-01-01', close_at = '2020-02-01'`]],
    base.includes("umum:PERIODE_SK_TIDAK_ADA") ? [] : ["umum:PERIODE_SK_TIDAK_ADA"],
  );
  check("... and no period is returned", noWindow.umum.periodeSk === null && codes(noWindow).includes("umum:PERIODE_SK_TIDAK_ADA"));
  const anyPeriod = (await one(`SELECT id FROM outline_submission_period LIMIT 1`)).id;
  const period = (from, to) => [
    [`UPDATE outline_submission_period SET open_at = '2020-01-01', close_at = '2020-02-01'`],
    [`UPDATE outline_submission_period SET open_at = DATE_ADD(NOW(), INTERVAL ? DAY), close_at = DATE_ADD(NOW(), INTERVAL ? DAY) WHERE id = ?`, [from, to, anyPeriod]],
  ];
  const open = await broken(period(-1, 5));
  check("open period -> SEDANG_BUKA", open.umum.periodeSk?.status === "SEDANG_BUKA" && !codes(open).includes("umum:PERIODE_SK_TIDAK_ADA"), open.umum);
  const upcoming = await broken(period(2, 5));
  check("scheduled period -> BELUM_DIBUKA", upcoming.umum.periodeSk?.status === "BELUM_DIBUKA" && !codes(upcoming).includes("umum:PERIODE_SK_TIDAK_ADA"), upcoming.umum);
  const deactivate = (role) => [
    `UPDATE users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id AND r.code = ? SET u.is_active = 0`,
    [role],
  ];
  await reports("no active Sekretariat", [deactivate("SEKRETARIAT")], ["umum:SEKRETARIAT_KOSONG"]);
  const noStudents = await broken([deactivate("STUDENT")]);
  check("no active student", codes(noStudents).includes("umum:MAHASISWA_KOSONG"));

  section("fakultas and prodi");
  // Only problems the data doesn't already have count as new.
  const fresh = (...list) => list.filter((c) => !base.includes(c));
  const set = (table, col, id, value) => [`UPDATE ${table} SET ${col} = ? WHERE id = ?`, [value, id]];
  await reports("fakultas without kode", [set("fakultas", "kode", INF.fakultas_id, "")], [`${fti}:DATA_FAKULTAS_KOSONG`]);
  await reports("no Dekan", [set("fakultas", "dekan_staff_usr_id", INF.fakultas_id, null)], [`${fti}:DEKAN_BELUM_ADA`]);
  const prodiImpact = (data) => allProblems(data).find((p) => p.code === "DATA_PRODI_KOSONG")?.impact;
  const noKode = await reports("prodi without kode", [set("program_studi", "kode", INF.id, "")], [`${inf}:DATA_PRODI_KOSONG`]);
  check("... and it only blocks the SK", /memverifikasi SK Penulisan/.test(prodiImpact(noKode)), prodiImpact(noKode));
  const noNama = await reports("prodi without nama", [set("program_studi", "nama", INF.id, "")], [`${inf}:DATA_PRODI_KOSONG`]);
  check("... and it blocks every document", /mulai dari formulir disposisi/.test(prodiImpact(noNama)), prodiImpact(noNama));
  const detached = await reports("prodi without fakultas", [set("program_studi", "fakultas_id", INF.id, null)], [`${inf}:DATA_PRODI_KOSONG`]);
  check("... and it is still listed", detached.tanpaFakultas.some((p) => p.id === Number(INF.id)));
  await reports("no Kaprodi", [set("program_studi", "kaprodi_staff_usr_id", INF.id, null)], [`${inf}:KAPRODI_BELUM_ADA`]);
  await reports(
    "Kaprodi account inactive",
    [[`UPDATE users SET is_active = 0 WHERE staff_usr_id = ?`, [INF.kaprodi_staff_usr_id]]],
    [`${inf}:AKUN_KAPRODI_TIDAK_AKTIF`],
  );
  const stranger = [`INSERT INTO staf (usr_id, nama, username) VALUES ('e2e-asing', 'E2E Orang Asing', 'e2e-asing')`];
  const unknown = await reports(
    "a Kaprodi SIMIKO doesn't know -> name problem, not 'signature missing'",
    [stranger, set("program_studi", "kaprodi_staff_usr_id", INF.id, "e2e-asing")],
    fresh(`${inf}:NAMA_TIDAK_COCOK`, `${inf}:AKUN_KAPRODI_TIDAK_AKTIF`),
  );
  const unknownProblem = allProblems(unknown).find((p) => p.detail?.includes("E2E Orang Asing"));
  check("... and asks nobody to upload a signature", unknownProblem && unknownProblem.contact === null, unknownProblem);

  section("SIMIKO cases (faked answers)");
  const infPairs = (sql, params) => /c_useradm u/.test(sql) && params?.[0] === INF.kaprodi_staff_usr_id;
  await reports("several dosen share the Kaprodi's name", [], [`${inf}:NAMA_GANDA`], {
    fake: (sql, params) => (infPairs(sql, params) && !/same_name/.test(sql) ? [[{ usrNama: "X" }, { usrNama: "X" }]] : undefined),
  });
  const infDosen = await one(
    `SELECT m.dsnId FROM widya_miko.m_dosen m JOIN dosen_bimbing_prodi b ON b.dosen_nidn = m.dsnId
     WHERE b.program_studi_id = ? AND m.dsnTtd <> '' LIMIT 1`,
    [INF.id],
  );
  const withSignature = (value) => ({
    fake: (sql, params) =>
      /SELECT dsnTtd AS signature_image/.test(sql) && params?.[0] === infDosen.dsnId ? [[{ signature_image: value }]] : undefined,
  });
  const only = (data, nidn) => data.pembimbing.dosen.find((d) => d.nidn === nidn)?.problems.map((p) => p.code).join();
  const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const garbage = Buffer.from("bukan gambar sama sekali").toString("base64");
  check("base64 that is no image passes hasSignature (the case this check exists for)", hasSignature(garbage) && hasSignature(PNG_1X1));
  for (const [name, value, code] of [
    ["no signature", null, "TTD_BELUM_ADA"],
    ["text instead of an image", garbage, "TTD_TIDAK_TERBACA"],
  ]) {
    const data = await broken([], withSignature(value));
    check(`pembimbing: ${name} -> ${code}`, only(data, infDosen.dsnId) === code, only(data, infDosen.dsnId));
  }

  section("pembimbing");
  await reports(
    "only one eligible pembimbing is not enough",
    [[`DELETE FROM dosen_bimbing_prodi WHERE program_studi_id = ? AND dosen_nidn <> ?`, [INF.id, infDosen.dsnId]]],
    [`${inf}:PEMBIMBING_KURANG`],
  );
  const [infNidns] = await db.query(`SELECT dosen_nidn FROM dosen_bimbing_prodi WHERE program_studi_id = ?`, [INF.id]);
  const inactive = await broken([[`UPDATE users SET is_active = 0 WHERE nidn IN (?)`, [infNidns.map((r) => r.dosen_nidn)]]]);
  const infAfter = inactive.fakultas.flatMap((f) => f.prodi).find((p) => p.id === Number(INF.id));
  check("inactive accounts: each dosen reported, none counts as ready",
    infNidns.every((r) => codes(inactive).includes(`dosen ${r.dosen_nidn}:AKUN_DOSEN_TIDAK_AKTIF`)) &&
      infAfter.pembimbing.siap === 0 && infAfter.problems.some((p) => p.code === "PEMBIMBING_KURANG"), infAfter);

  section("mahasiswa");
  const [[student]] = await db.query(
    `SELECT m.npm FROM mahasiswa m JOIN users u ON u.npm = m.npm AND u.is_active = 1
     WHERE m.program_studi_id = ? AND NOT EXISTS (SELECT 1 FROM outline o WHERE o.npm = m.npm) LIMIT 1`,
    [BD.id],
  );
  const outline = (status) => [
    `INSERT INTO outline (npm, program_studi_id, judul, status, cohort_tahun_akademik, cohort_periode_akademik)
     SELECT ?, ?, 'E2E', ?, cohort_tahun_akademik, cohort_periode_akademik FROM outline LIMIT 1`,
    [student.npm, BD.id, status],
  ];
  const user = (col, value) => [`UPDATE users SET ${col} = ? WHERE npm = ?`, [value, student.npm]];
  const mhs = `mhs ${student.npm}`;
  const noSig = await reports("in the flow without a signature", [outline("ACCEPTED"), user("signature_image", null)], [`${mhs}:TTD_MAHASISWA_BELUM_ADA`]);
  check("... with a message to send", /halaman Profil/.test(noSig.mahasiswa.mahasiswa[0]?.problems[0]?.message ?? ""));
  await reports("in the flow, account inactive", [outline("ACCEPTED"), user("is_active", 0)], [`${mhs}:MAHASISWA_TIDAK_AKTIF`]);
  await reports("not started yet: not listed", [user("signature_image", null)], []);
  await reports("outline rejected: not listed", [outline("REJECTED"), user("signature_image", null)], []);
  await reports(
    "attempt ended: not listed",
    [
      outline("ACCEPTED"),
      user("signature_image", null),
      [`INSERT INTO pengakhiran_skripsi (outline_id, alasan, catatan) SELECT id, 'DIBATALKAN', 'e2e' FROM outline WHERE npm = ?`, [student.npm]],
    ],
    [],
  );
  await reports("Bisnis Digital without a tahap", [[`UPDATE mahasiswa SET tahap_tugas_akhir = NULL WHERE npm = ?`, [student.npm]]], [`${mhs}:TAHAP_BELUM_DITENTUKAN`]);

  section("nothing was kept");
  const after = codes(await getDataReadiness());
  check("the result is the same as at the start", after.join() === base.join(), diff(after, base));
  check("no leftover rows", !(await one(`SELECT 1 FROM staf WHERE usr_id = 'e2e-asing'`)) && !(await one(`SELECT 1 FROM outline WHERE npm = ?`, [student.npm])));
}

run()
  .catch((err) => {
    failures.push("UNCAUGHT :: " + (err.stack || err));
    console.log("UNCAUGHT", err);
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${failures.length} failed`);
    failures.forEach((f) => console.log(" - " + f));
    await db.end();
    process.exit(failures.length ? 1 : 0);
  });
