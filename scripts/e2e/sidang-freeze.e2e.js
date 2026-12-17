// E2E test for the server freeze in Pengajuan Sidang, Sidang, Berkas Final and the SK Penulisan Skripsi bridge: an action that holds one DB
// connection while it asks the pool for another makes the whole backend hang as soon as enough people do it
// at the same moment. For each action, six people send it at once to a backend with three connections.
// Also tests the 10 second limit on waiting for a connection (src/db.js).
// Runs ONLY against a copy of the dev DB (it refuses the DB_NAME of .env). See README.md.
//   node scripts/e2e/snapshot.js backup <copy with "e2e" in its name>
//   DB_NAME=<copy> node scripts/e2e/sidang-freeze.e2e.js
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const ROOT = path.resolve(__dirname, "../..");
const dotenv = require(ROOT + "/node_modules/dotenv");
const NORMAL_DB = dotenv.parse(fs.readFileSync(ROOT + "/.env")).DB_NAME;
dotenv.config({ path: ROOT + "/.env", quiet: true });
const mysql = require(ROOT + "/node_modules/mysql2/promise");
const jwt = require(ROOT + "/node_modules/jsonwebtoken");

const PORT = Number(process.env.E2E_PORT ?? 3101);
const BASE = `http://127.0.0.1:${PORT}`;
if (PORT === 3001) throw new Error("Refusing to use port 3001 (dev server).");
if (process.env.DB_NAME === NORMAL_DB || !/e2e/i.test(process.env.DB_NAME ?? "")) {
  throw new Error(`Refusing to run on ${process.env.DB_NAME}: copy the DB with snapshot.js and pass DB_NAME=<copy with "e2e" in its name>.`);
}

const PEOPLE = 6; // at once, on DB_CONNECTION_LIMIT=3
const ACTION_TIMEOUT = 20000;
const PRODI = 7; // INF
const FILE = Buffer.from("%PDF-1.4\n% e2e\n%%EOF").toString("base64");

let pass = 0;
let fail = 0;
const failures = [];
const summary = [];
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    const d = (detail === undefined ? "" : typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 1500);
    failures.push(`${name} :: ${d}`);
    console.log(`  FAIL ${name}  ${d}`);
  }
  return !!cond;
}
const section = (t) => console.log(`\n== ${t}`);

let pool;
let server = null;
let serverLog = () => "";
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0] ?? null;
const insert = async (table, row) => (await q(`INSERT INTO ${table} SET ?`, [row])).insertId;

async function tokenFor(userId) {
  const rows = await q(
    `SELECT DISTINCT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ? AND ur.is_active = 1 AND r.is_active = 1`,
    [userId],
  );
  const roles = rows.map((r) => r.code);
  const userType = roles.includes("STUDENT") ? "STUDENT" : roles.includes("LECTURER") || roles.includes("KAPRODI") ? "LECTURER" : roles[0] ?? null;
  return jwt.sign({ sub: String(userId), roles, userType }, process.env.JWT_SECRET, { expiresIn: "2h" });
}

// status 0 = no answer within the timeout.
async function api(method, url, token, body, timeout = ACTION_TIMEOUT) {
  try {
    const res = await fetch(BASE + url, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, message: json?.message, data: json?.data };
  } catch (err) {
    return { status: 0, message: err.name === "TimeoutError" ? "no answer" : `no answer: ${err.message}` };
  }
}

async function startServer() {
  const proc = spawn(process.execPath, ["src/simsi.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DB_CONNECTION_LIMIT: "3", SMTP_HOST: "127.0.0.1", SMTP_PORT: "1", SMTP_SECURE: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  serverLog = () => log;
  for (let i = 0; i < 180; i++) {
    if (proc.exitCode !== null) break;
    try {
      const r = await fetch(BASE + "/health");
      if (r.ok) return proc;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  proc.kill();
  throw new Error("backend did not start:\n" + log);
}
async function restartServer() {
  const gone = new Promise((r) => server.once("exit", r));
  server.kill();
  await gone;
  server = await startServer();
}

const simikoChecksum = async () =>
  JSON.stringify(await q("CHECKSUM TABLE widya_miko.m_dosen, widya_miko.c_useradm, widya_miko.m_usermhs"));

(async () => {
  try {
    const health = await fetch(BASE + "/health").catch(() => null);
    if (health) throw new Error(`port ${PORT} is already in use`);
    pool = mysql.createPool({
      host: process.env.DB_HOST,
      port: process.env.DB_PORT,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      connectionLimit: 3,
      dateStrings: true,
    });
    const simikoBefore = await simikoChecksum();
    server = await startServer();
    await run();
    check("SIMIKO (widya_miko) unchanged by the run", (await simikoChecksum()) === simikoBefore);
  } catch (err) {
    fail++;
    failures.push("UNCAUGHT :: " + (err.stack || err));
    console.log("UNCAUGHT", err);
  } finally {
    if (server) server.kill();
    if (pool) await pool.end();
    if (summary.length) {
      section(`summary (${PEOPLE} people at once, 3 connections)`);
      summary.forEach((s) => console.log(`  ${s.froze ? "FREEZES" : "ok     "} ${s.name}: ${s.answered}/${PEOPLE} answered, slowest ${s.ms} ms${s.deadlocks ? `, ${s.deadlocks} hit a MySQL deadlock` : ""}`));
    }
    console.log(`\n${pass} passed, ${fail} failed`);
    if (failures.length) console.log("\nFailures:\n" + failures.map((f) => " - " + f).join("\n"));
    process.exit(fail ? 1 : 0);
  }
})();

async function run() {
  // ---------- fixtures ----------
  section("fixtures");
  const kaprodi = await one(
    `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = 'KAPRODI'
     WHERE u.is_active = 1 AND u.staff_usr_id = (SELECT kaprodi_staff_usr_id FROM program_studi WHERE id = ?) LIMIT 1`,
    [PRODI],
  );
  const dosen = await q(
    `SELECT d.nidn, MIN(u.id) uid FROM dosen d JOIN users u ON u.nidn = d.nidn AND u.is_active = 1
     JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = 'PEMBIMBING'
     GROUP BY d.nidn ORDER BY d.nidn LIMIT 4`,
  );
  const studentRole = await one(`SELECT id FROM roles WHERE code = 'STUDENT'`);
  if (!check("fixture: Kaprodi INF and four dosen with an account", kaprodi && dosen.length === 4)) throw new Error("fixtures missing");
  const [pembimbing1, pembimbing2, penguji1, penguji2] = dosen;
  for (const [d, role] of [[penguji1, "PENGUJI_1"], [penguji2, "PENGUJI_2"]]) {
    await q(`INSERT IGNORE INTO dosen_uji_sidang_skripsi_prodi (dosen_nidn, program_studi_id, role, jenis) VALUES (?, ?, ?, 'SKRIPSI')`, [d.nidn, PRODI, role]);
  }

  await q(`UPDATE sidang_submission_period SET open_at = DATE_SUB(NOW(), INTERVAL 3 DAY), close_at = DATE_SUB(NOW(), INTERVAL 2 DAY)`);
  await q(`UPDATE sidang_submission_period SET close_at = DATE_ADD(NOW(), INTERVAL 30 DAY) WHERE jenis = 'SKRIPSI' ORDER BY id DESC LIMIT 1`);
  const period = (await one(`SELECT id FROM sidang_submission_period WHERE close_at > NOW()`)).id;

  // Students with Konsultasi Skripsi finished: kartu and SK files ready, no pengajuan sidang yet. Each of the
  // six requests gets its own student, so every one of them has to go all the way through.
  async function createStudent(i) {
    const npm = `E2E00${20 + i}`;
    await insert("mahasiswa", { npm, nama: `E2E Mahasiswa Sidang ${i}`, sks: 144, program_studi_id: PRODI, tahap_tugas_akhir: "SKRIPSI" });
    const uid = await insert("users", { username: npm, npm, is_active: 1 });
    await insert("user_roles", { user_id: uid, role_id: studentRole.id, program_studi_id: PRODI, is_active: 1 });
    const pembimbing = { pembimbing1_nidn: pembimbing1.nidn, pembimbing2_nidn: pembimbing2.nidn };
    const judul = `Sistem Informasi Sidang ${i}`;
    const outlineId = await insert("outline", { npm, judul, status: "ACCEPTED", program_studi_id: PRODI, ...pembimbing });
    const now = new Date();
    const skId = await insert("pengajuan_sk_penelitian", { outline_id: outlineId, status: "COMPLETED", jenis_sk: "SKRIPSI", nomor_surat: `E2E/${npm}`, verified_at: now, completed_at: now });
    for (const type of ["SK_PENUNJUKAN_PEMBIMBING", "SURAT_PENYELESAIAN_SKRIPSI"]) {
      await insert("pengajuan_sk_penelitian_files", { pengajuan_sk_penelitian_id: skId, file_type: type, file_name: `${type}.pdf`, mime_type: "application/pdf", file_content: FILE, source: "GENERATED", status: "VERIFIED" });
    }
    const skripsiId = await insert("skripsi", { outline_id: outlineId, npm, judul, status: "COMPLETED", jalur: "SKRIPSI", program_studi_id: PRODI, ...pembimbing, perlu_surat_pengantar: 0, completed_at: now });
    await insert("kartu_konsultasi_skripsi", { skripsi_id: skripsiId, is_completed: 1, completed_at: now, file_content: FILE, file_name: "kartu.pdf", mime_type: "application/pdf" });
    return { npm, uid, skripsiId, token: await tokenFor(uid) };
  }
  const students = [];
  for (let i = 1; i <= PEOPLE; i++) students.push(await createStudent(i));
  const otherUser = await createStudent(PEOPLE + 1);
  const kaprodiToken = await tokenFor(kaprodi.id);
  const pengujiToken = await tokenFor(penguji1.uid);

  // ---------- state before each action (SQL, so a freeze in one action doesn't affect the next) ----------
  const PENGAJUAN = "(SELECT id FROM pengajuan_sidang WHERE skripsi_id = ?)";
  const SIDANG = "(SELECT id FROM sidang WHERE skripsi_id = ?)";
  async function reset(S) {
    for (const [table, where] of [
      ["pengajuan_sk_skripsi_lanjutan", "skripsi_id = ?"],
      ["pengumpulan_berkas_final", "skripsi_id = ?"],
      ["revisi_pasca_sidang", `sidang_id IN ${SIDANG}`],
      ["sidang_notulen", `sidang_id IN ${SIDANG}`],
      ["sidang", "skripsi_id = ?"],
      ["pengajuan_sidang_files", `pengajuan_sidang_id IN ${PENGAJUAN}`],
      ["pengajuan_sidang_kaprodi", `pengajuan_sidang_id IN ${PENGAJUAN}`],
      ["pengajuan_sidang", "skripsi_id = ?"],
    ]) await q(`DELETE FROM ${table} WHERE ${where}`, [S.skripsiId]);
  }
  async function pengajuan(S, status, kaprodiStatus, files = {}) {
    const id = await insert("pengajuan_sidang", { skripsi_id: S.skripsiId, jenis: "SKRIPSI", status, ujian_ke: 1, sidang_submission_period_id: null });
    await insert("pengajuan_sidang_kaprodi", { pengajuan_sidang_id: id, status: kaprodiStatus, penguji1_nidn: penguji1.nidn, penguji2_nidn: penguji2.nidn });
    for (const [type, kaprodiFileStatus] of Object.entries(files)) {
      await insert("pengajuan_sidang_files", {
        pengajuan_sidang_id: id, file_type: type, file_name: `${type}.pdf`, mime_type: "application/pdf", file_content: FILE, source: "UPLOADED", status: "SUBMITTED",
        kaprodi_status: kaprodiFileStatus, kaprodi_verified_at: kaprodiFileStatus === "VERIFIED" ? new Date() : null,
      });
    }
    return id;
  }
  // The files the system attaches, already there with the same content (the normal case once a draft exists).
  async function pengajuanWithSystemFiles(S, status, kaprodiStatus) {
    const id = await pengajuan(S, status, kaprodiStatus);
    for (const [type, fileName] of Object.entries({ KARTU_KONSULTASI_SKRIPSI: "kartu.pdf", SK_PENUNJUKAN_PEMBIMBING: "SK_PENUNJUKAN_PEMBIMBING.pdf", SURAT_PERNYATAAN_PENYELESAIAN: "SURAT_PENYELESAIAN_SKRIPSI.pdf" })) {
      await insert("pengajuan_sidang_files", { pengajuan_sidang_id: id, file_type: type, file_name: fileName, mime_type: "application/pdf", file_content: FILE, source: "SYSTEM", status: "VERIFIED" });
    }
  }
  async function sidang(S, status, hasil = null) {
    const id = await insert("sidang", { skripsi_id: S.skripsiId, jenis: "SKRIPSI", pengajuan_sidang_id: await pengajuan(S, "COMPLETED", "COMPLETED"), status, hasil_sidang: hasil });
    for (const role of ["PENGUJI_1", "PENGUJI_2"]) await insert("sidang_notulen", { sidang_id: id, role });
    return id;
  }
  const UPLOADS = [
    "BERKAS_SKRIPSI", "SURAT_PERNYATAAN_TIDAK_PLAGIAT", "JURNAL", "PAS_FOTO", "KTM", "BUKTI_PEMBAYARAN", "LEMBAR_KONSULTASI_JURNAL",
    "REKAP_NILAI", "BUKTI_HADIR_SIDANG", "KARTU_KONSULTASI_PA", "KARTU_PRAKTIKUM", "SERTIFIKAT_POINT",
  ];
  const SYSTEM_FILES = "KARTU_KONSULTASI_SKRIPSI,SK_PENUNJUKAN_PEMBIMBING,SURAT_PERNYATAAN_PENYELESAIAN";

  // ---------- what each action must have written ----------
  const pengajuanOf = (S) => q(`SELECT * FROM pengajuan_sidang WHERE skripsi_id = ? ORDER BY id`, [S.skripsiId]);
  const kaprodiOf = (S) => q(`SELECT * FROM pengajuan_sidang_kaprodi WHERE pengajuan_sidang_id IN ${PENGAJUAN} ORDER BY id`, [S.skripsiId]);
  const filesOf = async (pengajuanId) => (await q(`SELECT file_type t FROM pengajuan_sidang_files WHERE pengajuan_sidang_id = ? ORDER BY t`, [pengajuanId])).map((f) => f.t).sort().join();
  const notified = async (S, type) => Number((await one(`SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND type = ?`, [S.uid, type])).n) === 1;

  // Every action succeeds, because only then is it certain that it reached each of its lookups.
  // mayDeadlock: attachSidangSystemFiles deletes and inserts the files of a brand-new pengajuan, and MySQL can
  // refuse one of two students doing that at the same moment (ER_LOCK_DEADLOCK, a 500). That is another bug than
  // the freeze and comes after the lookups, so those requests are reported and sent again one by one.
  const actions = [
    {
      name: "initKaprodi, new form",
      mayDeadlock: true,
      setup: () => {},
      send: (S) => api("POST", `/pengajuan-sidang-kaprodi/${S.skripsiId}/init`, S.token),
      status: 201,
      written: async (S) => {
        const [ps, ...more] = await pengajuanOf(S);
        const forms = await kaprodiOf(S);
        return !more.length && ps?.status === "DRAFT" && Number(ps.sidang_submission_period_id) === period && forms.length === 1 && forms[0].status === "DRAFT" && (await filesOf(ps.id)) === SYSTEM_FILES;
      },
    },
    {
      name: "initKaprodi, form already there",
      setup: (S) => pengajuanWithSystemFiles(S, "DRAFT", "DRAFT"),
      send: (S) => api("POST", `/pengajuan-sidang-kaprodi/${S.skripsiId}/init`, S.token),
      status: 200,
      written: async (S) => {
        const rows = await pengajuanOf(S);
        return rows.length === 1 && (await kaprodiOf(S)).length === 1 && (await filesOf(rows[0].id)) === SYSTEM_FILES;
      },
    },
    {
      name: "reviewFileKaprodi",
      setup: (S) => pengajuan(S, "DRAFT", "SUBMITTED", { BERKAS_SKRIPSI: null }),
      send: (S) => api("PATCH", `/pengajuan-sidang-kaprodi/${S.skripsiId}/files/BERKAS_SKRIPSI/status`, kaprodiToken, { status: "VERIFIED" }),
      status: 200,
      written: async (S) => {
        const file = await one(`SELECT kaprodi_status s, kaprodi_verified_at v FROM pengajuan_sidang_files WHERE pengajuan_sidang_id IN ${PENGAJUAN}`, [S.skripsiId]);
        return file.s === "VERIFIED" && !!file.v;
      },
    },
    {
      name: "reviewKaprodi",
      setup: (S) => pengajuan(S, "DRAFT", "SUBMITTED", { BERKAS_SKRIPSI: "VERIFIED", SURAT_PERNYATAAN_TIDAK_PLAGIAT: "VERIFIED" }),
      send: (S) => api("PATCH", `/pengajuan-sidang-kaprodi/${S.skripsiId}/review`, kaprodiToken, { action: "VALID" }),
      status: 200,
      written: async (S) => (await kaprodiOf(S))[0].status === "VALID" && (await notified(S, "SIDANG_KAPRODI_VALID")),
    },
    {
      name: "initPengajuanSidang, draft already there",
      setup: (S) => pengajuanWithSystemFiles(S, "DRAFT", "VALID"),
      send: (S) => api("POST", `/pengajuan-sidang/${S.skripsiId}/init`, S.token),
      status: 200,
      written: async (S) => {
        const rows = await pengajuanOf(S);
        return rows.length === 1 && (await filesOf(rows[0].id)) === SYSTEM_FILES;
      },
    },
    {
      // Not a state the app makes by itself (the two rows are always completed together), but the only one in
      // which this action looks up the open sidang period, inside its transaction.
      name: "initPengajuanSidang, new draft",
      mayDeadlock: true,
      setup: (S) => pengajuan(S, "COMPLETED", "VALID"),
      send: (S) => api("POST", `/pengajuan-sidang/${S.skripsiId}/init`, S.token),
      status: 201,
      written: async (S) => {
        const rows = await pengajuanOf(S);
        return rows.length === 2 && rows[1].status === "DRAFT" && Number(rows[1].sidang_submission_period_id) === period && (await filesOf(rows[1].id)) === SYSTEM_FILES;
      },
    },
    {
      name: "submitPengajuanSidang",
      setup: (S) => pengajuan(S, "DRAFT", "VALID", Object.fromEntries(UPLOADS.map((t) => [t, null]))),
      send: (S) => api("POST", `/pengajuan-sidang/${S.skripsiId}/submit`, S.token),
      status: 200,
      written: async (S) => {
        const [ps] = await pengajuanOf(S);
        return ps.status === "SUBMITTED" && !!ps.submitted_at && Number(ps.sidang_submission_period_id) === period;
      },
    },
    {
      name: "submitNotulen",
      setup: (S) => sidang(S, "ONGOING"),
      send: (S) => api("POST", `/sidang/${S.skripsiId}/notulen`, pengujiToken, { note: `Catatan untuk ${S.npm}` }),
      status: 200,
      written: async (S) => {
        const rows = await q(`SELECT role, note, submitted_at FROM sidang_notulen WHERE sidang_id IN ${SIDANG} ORDER BY role`, [S.skripsiId]);
        return rows[0].note === `Catatan untuk ${S.npm}` && !!rows[0].submitted_at && rows[1].note === null;
      },
    },
    {
      name: "initPengumpulan (Berkas Final)",
      setup: async (S) => insert("revisi_pasca_sidang", { sidang_id: await sidang(S, "COMPLETED", "LULUS"), is_completed: 1 }),
      send: (S) => api("POST", `/pengumpulan-berkas-final/${S.skripsiId}/init`, S.token),
      status: 200,
      written: async (S) => {
        const rows = await q(`SELECT status FROM pengumpulan_berkas_final WHERE skripsi_id = ?`, [S.skripsiId]);
        return rows.length === 1 && rows[0].status === "DRAFT";
      },
    },
    {
      name: "forward (SK Penulisan Skripsi bridge)",
      setup: async (S) => insert("pengajuan_sk_skripsi_lanjutan", { skripsi_id: S.skripsiId, seminar_sidang_id: await sidang(S, "COMPLETED", "LULUS"), status: "WAITING_KAPRODI", judul_seminar: "Judul", judul_skripsi: "Judul" }),
      send: (S) => api("POST", `/sk-skripsi-lanjutan/${S.skripsiId}/forward`, kaprodiToken),
      status: 200,
      written: async (S) => {
        const row = await one(`SELECT status, forwarded_by_user_id u FROM pengajuan_sk_skripsi_lanjutan WHERE skripsi_id = ?`, [S.skripsiId]);
        return row.status === "WAITING_SEKRETARIAT" && Number(row.u) === Number(kaprodi.id) && (await notified(S, "SK_SKRIPSI_LANJUTAN_FORWARDED"));
      },
    },
  ];

  for (const a of actions) {
    section(a.name);
    for (const S of students) {
      await reset(S);
      await a.setup(S);
    }
    const logStart = serverLog().length;
    const t0 = Date.now();
    const res = await Promise.all(students.map((S) => a.send(S)));
    const ms = Date.now() - t0;
    // 503: nobody got a connection within the time limit of src/db.js, which is what a freeze looks like with it.
    const answered = res.filter((r) => r.status !== 0 && r.status !== 503).length;
    const deadlocks = (serverLog().slice(logStart).match(/code: 'ER_LOCK_DEADLOCK'/g) ?? []).length;
    if (a.mayDeadlock && deadlocks && res.filter((r) => r.status === 500).length === deadlocks) {
      console.log(`  KNOWN BUG ${deadlocks} of ${PEOPLE} refused by a MySQL deadlock (500), sent again one by one`);
      for (const [i, S] of students.entries()) if (res[i].status === 500) res[i] = await a.send(S);
    }
    check(`${a.name}: all ${PEOPLE} answered ${a.status} within ${ACTION_TIMEOUT / 1000} s`, res.every((r) => r.status === a.status), res.map((r) => [r.status, r.message]));

    const after = await api("GET", "/skripsi/me", otherUser.token, undefined, 10000);
    check(`${a.name}: another user can still use the app afterwards`, after.status === 200, [after.status, after.message]);
    const froze = answered < PEOPLE || after.status !== 200;
    summary.push({ name: a.name, froze, answered, ms, deadlocks });
    if (froze) {
      await restartServer();
      continue;
    }
    const wrong = [];
    for (const S of students) if (!(await a.written(S))) wrong.push(S.npm);
    check(`${a.name}: done for all ${PEOPLE}`, wrong.length === 0, { wrong, log: serverLog().slice(-600) });
  }

  // ---------- the time limit on waiting for a connection (src/db.js) ----------
  // Three forwards wait for outlines this test has locked, so they hold all three connections of the backend.
  section("all connections busy: the others get a 503 after 10 s");
  for (const S of students) {
    await reset(S);
    await actions.at(-1).setup(S);
  }
  const blocked = students.slice(0, 3);
  await api("GET", "/skripsi/me", otherUser.token);
  const lock = await pool.getConnection();
  try {
    await lock.beginTransaction();
    await lock.query(`SELECT o.id FROM outline o JOIN skripsi s ON s.outline_id = o.id WHERE s.id IN (?) FOR UPDATE OF o`, [blocked.map((S) => S.skripsiId)]);
    const holding = Promise.all(blocked.map((S) => actions.at(-1).send(S)));
    await new Promise((r) => setTimeout(r, 1000));
    const logStart = serverLog().length;
    const t0 = Date.now();
    const busy = await Promise.all([1, 2, 3].map(() => api("GET", "/skripsi/me", otherUser.token)));
    const ms = Date.now() - t0;
    check("three other requests: 503 with the message", busy.every((r) => r.status === 503 && r.message === "Server sedang sibuk. Silakan coba lagi."), busy.map((r) => [r.status, r.message]));
    check("after about 10 s", ms >= 9500 && ms < 13000, `${ms} ms`);
    check("the server log names the action and the user", (serverLog().slice(logStart).match(new RegExp(`\\[db busy\\] \\S+ GET /skripsi/me user=${otherUser.uid}\\b`, "g")) ?? []).length === 3, serverLog().slice(logStart, logStart + 600));
    await lock.commit();
    const held = await holding;
    check("the three that had a connection still finish", held.every((r) => r.status === 200), held.map((r) => [r.status, r.message]));
  } finally {
    await lock.rollback();
    lock.release();
  }
  const again = await Promise.all(Array.from({ length: 9 }, () => api("GET", "/skripsi/me", otherUser.token)));
  check("no connection got lost: nine requests at once work afterwards", again.every((r) => r.status === 200), again.map((r) => [r.status, r.message]));

  // The pool itself, with one connection, as the old freeze used it: hold one and ask for another.
  section("holding the only connection and asking for another");
  process.env.DB_CONNECTION_LIMIT = "1";
  const db = require(ROOT + "/src/db");
  const held = await db.getConnection();
  const codes = await Promise.all([db.getConnection(), db.query("SELECT 1")].map((p) => p.then(() => "got one", (err) => err.code)));
  check("getConnection() and query() both give up", codes.every((c) => c === "DB_ACQUIRE_TIMEOUT"), codes);
  held.release();
  const [[row]] = await db.query("SELECT 1 AS n");
  check("the pool works again once it is released", row.n === 1);
  await db.end();
}
