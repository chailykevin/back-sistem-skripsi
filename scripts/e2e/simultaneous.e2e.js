// E2E test for several people acting at the same moment in disposisi and SK Penulisan: MySQL must not refuse one
// of them with a deadlock (ER_LOCK_DEADLOCK, a 500), and no two letters may get the same number.
// Runs ONLY against a copy of the dev DB (it refuses the DB_NAME of .env). See README.md.
//   node scripts/e2e/snapshot.js backup <copy with "e2e" in its name>
//   DB_NAME=<copy> node scripts/e2e/simultaneous.e2e.js
// E2E_ROUNDS (default 8): how often each case is repeated; a deadlock needs the right timing.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");
const ROOT = path.resolve(__dirname, "../..");
const dotenv = require(ROOT + "/node_modules/dotenv");
const NORMAL_DB = dotenv.parse(fs.readFileSync(ROOT + "/.env")).DB_NAME;
dotenv.config({ path: ROOT + "/.env", quiet: true });
const mysql = require(ROOT + "/node_modules/mysql2/promise");
const jwt = require(ROOT + "/node_modules/jsonwebtoken");
const { hasSignature } = require(ROOT + "/src/utils/signature");

const PORT = Number(process.env.E2E_PORT ?? 3101);
const BASE = `http://127.0.0.1:${PORT}`;
const ROUNDS = Number(process.env.E2E_ROUNDS ?? 8);
if (PORT === 3001) throw new Error("Refusing to use port 3001 (dev server).");
if (process.env.DB_NAME === NORMAL_DB || !/e2e/i.test(process.env.DB_NAME ?? "")) {
  throw new Error(`Refusing to run on ${process.env.DB_NAME}: copy the DB with snapshot.js and pass DB_NAME=<copy with "e2e" in its name>.`);
}

const INF = 7;
const BD = 9;
const FILE = Buffer.from("%PDF-1.4\n% e2e\n%%EOF").toString("base64");

// 160x60 transparent PNG with a black bar: the signature normaliser refuses a 1x1 image.
function signaturePng() {
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const [w, h] = [160, 60];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 25; y < 35; y++) for (let x = 20; x < 140; x++) raw[y * (w * 4 + 1) + 1 + x * 4 + 3] = 255;
  return "data:image/png;base64," + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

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
    const d = (detail === undefined ? "" : JSON.stringify(detail)).slice(0, 1500);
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
  const roles = (
    await q(
      `SELECT DISTINCT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = ? AND ur.is_active = 1 AND r.is_active = 1`,
      [userId],
    )
  ).map((r) => r.code);
  return jwt.sign({ sub: String(userId), roles, userType: roles.includes("STUDENT") ? "STUDENT" : "LECTURER" }, process.env.JWT_SECRET, { expiresIn: "2h" });
}

async function api(method, url, token, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, message: json?.message };
}

async function startServer() {
  const proc = spawn(process.execPath, ["src/simsi.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), SMTP_HOST: "127.0.0.1", SMTP_PORT: "1", SMTP_SECURE: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  serverLog = () => log;
  for (let i = 0; i < 180 && proc.exitCode === null; i++) {
    if ((await fetch(BASE + "/health").catch(() => null))?.ok) return proc;
    await new Promise((r) => setTimeout(r, 500));
  }
  proc.kill();
  throw new Error("backend did not start:\n" + log);
}

(async () => {
  try {
    if (await fetch(BASE + "/health").catch(() => null)) throw new Error(`port ${PORT} is already in use`);
    pool = mysql.createPool({
      host: process.env.DB_HOST,
      port: process.env.DB_PORT,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      connectionLimit: 3,
      dateStrings: true,
    });
    const fks = await one(`SELECT COUNT(*) n FROM information_schema.referential_constraints WHERE constraint_schema = DATABASE()`);
    if (!Number(fks.n)) throw new Error("this copy has no foreign keys: make a new one with snapshot.js");
    server = await startServer();
    await run();
  } catch (err) {
    fail++;
    failures.push("UNCAUGHT :: " + (err.stack || err));
    console.log("UNCAUGHT", err);
  } finally {
    if (server) server.kill();
    if (pool) await pool.end();
    if (summary.length) {
      section(`summary (${ROUNDS} rounds each)`);
      summary.forEach((s) => console.log(`  ${s.deadlocks ? "DEADLOCK" : "ok      "} ${s.name}: ${s.deadlocks} of ${s.sent} refused by a deadlock`));
    }
    console.log(`\n${pass} passed, ${fail} failed`);
    if (failures.length) console.log("\nFailures:\n" + failures.map((f) => " - " + f).join("\n"));
    process.exit(fail ? 1 : 0);
  }
})();

async function run() {
  // ---------- fixtures ----------
  section("fixtures");
  const userWithRole = async (code, where = "1 = 1", params = []) =>
    (
      await one(
        `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = ?
         WHERE u.is_active = 1 AND ${where} ORDER BY u.id LIMIT 1`,
        [code, ...params],
      )
    )?.id;
  const kaprodiOf = (prodi) => userWithRole("KAPRODI", "u.staff_usr_id = (SELECT kaprodi_staff_usr_id FROM program_studi WHERE id = ?)", [prodi]);
  const kaprodiIds = { [INF]: await kaprodiOf(INF), [BD]: await kaprodiOf(BD) };
  const sekretariat = await userWithRole("SEKRETARIAT");
  const dosen = (
    await q(
      `SELECT b.dosen_nidn nidn, m.dsnTtd ttd FROM dosen_bimbing_prodi b JOIN widya_miko.m_dosen m ON m.dsnId = b.dosen_nidn
       WHERE b.program_studi_id = ? AND b.dosen_nidn IN (SELECT dosen_nidn FROM dosen_bimbing_prodi WHERE program_studi_id = ?) ORDER BY b.dosen_nidn`,
      [INF, BD],
    )
  ).filter((d) => hasSignature(d.ttd));
  if (!check("fixture: Kaprodi INF and BD, Sekretariat, two pembimbing for both prodi", kaprodiIds[INF] && kaprodiIds[BD] && sekretariat && dosen.length >= 2)) {
    throw new Error("fixtures missing");
  }
  const [P1, P2] = dosen.map((d) => d.nidn);
  const kToken = { [INF]: await tokenFor(kaprodiIds[INF]), [BD]: await tokenFor(kaprodiIds[BD]) };
  const sekToken = await tokenFor(sekretariat);
  const studentRole = (await one(`SELECT id FROM roles WHERE code = 'STUDENT'`)).id;
  const signature = signaturePng();

  async function createStudent(npm, prodi) {
    await insert("mahasiswa", { npm, nama: `E2E Serentak ${npm}`, sks: 144, program_studi_id: prodi, tahap_tugas_akhir: "SKRIPSI" });
    const uid = await insert("users", { username: npm, npm, is_active: 1, signature_image: signature });
    await insert("user_roles", { user_id: uid, role_id: studentRole, program_studi_id: prodi, is_active: 1 });
    const outlineId = await insert("outline", { npm, judul: `Sistem Informasi ${npm}`, status: "ACCEPTED", program_studi_id: prodi });
    return { npm, uid, prodi, outlineId, token: await tokenFor(uid) };
  }
  const inf = [];
  const bd = [];
  for (let i = 1; i <= 6; i++) {
    inf.push(await createStudent(`E2E003${i}`, INF));
    bd.push(await createStudent(`E2E004${i}`, BD));
  }
  const mixedProdi = [0, 1, 2].flatMap((i) => [inf[i], bd[i]]);

  // ---------- state before each round ----------
  async function reset(S) {
    const disposisi = "(SELECT id FROM pengajuan_disposisi_pembimbing WHERE outline_id = ?)";
    for (const [table, where] of [
      ["skripsi", "outline_id = ?"],
      ["pengajuan_sk_penelitian_files", "pengajuan_sk_penelitian_id IN (SELECT id FROM pengajuan_sk_penelitian WHERE outline_id = ?)"],
      ["pengajuan_sk_penelitian", "outline_id = ?"],
      ["konsultasi_outline_submission", "konsultasi_outline_stage_id IN (SELECT st.id FROM konsultasi_outline_stage st JOIN kartu_konsultasi_outline k ON k.id = st.kartu_konsultasi_outline_id WHERE k.outline_id = ?)"],
      ["konsultasi_outline_stage", "kartu_konsultasi_outline_id IN (SELECT id FROM kartu_konsultasi_outline WHERE outline_id = ?)"],
      ["kartu_konsultasi_outline", "outline_id = ?"],
      ["pengajuan_disposisi_pembimbing_file", `pengajuan_disposisi_pembimbing_id IN ${disposisi}`],
      ["pengajuan_disposisi_pembimbing", "outline_id = ?"],
    ]) await q(`DELETE FROM ${table} WHERE ${where}`, [S.outlineId]);
  }
  async function disposisi(S, status, extra = {}) {
    S.disposisiId = await insert("pengajuan_disposisi_pembimbing", {
      outline_id: S.outlineId, npm: S.npm, program_studi_id: S.prodi, no_hp: "081234567890",
      pembimbing1_diajukan_nidn: P1, pembimbing2_diajukan_nidn: P2, perlu_surat_pengantar: 0,
      syarat_transkrip: 1, status, submitted_at: new Date(), ...extra,
    });
    await insert("pengajuan_disposisi_pembimbing_file", { pengajuan_disposisi_pembimbing_id: S.disposisiId, file_type: "TRANSKRIP", file_content: FILE, file_name: "transkrip.pdf" });
  }
  // An SK with every file checked, ready for VERIFY.
  async function skReady(S) {
    await disposisi(S, "APPROVED", { pembimbing1_ditetapkan_nidn: P1, pembimbing2_ditetapkan_nidn: P2 });
    await q(`UPDATE outline SET pembimbing1_nidn = ?, pembimbing2_nidn = ? WHERE id = ?`, [P1, P2, S.outlineId]);
    await insert("kartu_konsultasi_outline", { outline_id: S.outlineId, is_completed: 1, completed_at: new Date() });
    const skId = await insert("pengajuan_sk_penelitian", { outline_id: S.outlineId, status: "SUBMITTED", submitted_at: new Date() });
    for (const type of ["PENGAJUAN_DISPOSISI_PEMBIMBING", "TRANSKRIP_NILAI", "KARTU_KONSULTASI_OUTLINE", "FILE_OUTLINE", "HALAMAN_PERSETUJUAN"]) {
      await insert("pengajuan_sk_penelitian_files", { pengajuan_sk_penelitian_id: skId, file_type: type, file_name: `${type}.pdf`, mime_type: "application/pdf", file_content: FILE, source: "SYSTEM", status: "VERIFIED" });
    }
  }

  // Konsultasi outline finished, the SK still a DRAFT.
  async function skDraft(S) {
    await disposisi(S, "APPROVED", { pembimbing1_ditetapkan_nidn: P1, pembimbing2_ditetapkan_nidn: P2 });
    await insert("pengajuan_disposisi_pembimbing_file", { pengajuan_disposisi_pembimbing_id: S.disposisiId, file_type: "PENGAJUAN_DISPOSISI_PEMBIMBING", file_content: FILE, file_name: "formulir.pdf" });
    const kartuId = await insert("kartu_konsultasi_outline", { outline_id: S.outlineId, is_completed: 1, completed_at: new Date(), file_content: FILE, file_name: "kartu.pdf", mime_type: "application/pdf" });
    const stageId = await insert("konsultasi_outline_stage", { kartu_konsultasi_outline_id: kartuId, stage: "PEMBIMBING_1", pembimbing_nidn: P1, current_status: "ACCEPTED", current_submission_no: 1, started_at: new Date() });
    await insert("konsultasi_outline_submission", { konsultasi_outline_stage_id: stageId, submission_no: 1, file_outline: FILE, file_outline_name: "outline.pdf", submitted_by_user_id: S.uid });
    const skId = await insert("pengajuan_sk_penelitian", { outline_id: S.outlineId, status: "DRAFT" });
    await insert("pengajuan_sk_penelitian_files", { pengajuan_sk_penelitian_id: skId, file_type: "HALAMAN_PERSETUJUAN", file_name: "halaman.pdf", mime_type: "application/pdf", file_content: FILE, source: "SYSTEM", status: "VERIFIED" });
  }

  // ---------- actions ----------
  const surat = (yes) => ({ perluSuratPengantar: yes, namaPerusahaan: yes ? "PT E2E" : null, alamatPerusahaan: yes ? "Jl. E2E No. 1" : null });
  const create = (S, yes) => api("POST", "/pengajuan-disposisi-pembimbing", S.token, { outlineId: S.outlineId, noHp: "081234567890", pembimbing1DiajukanNidn: P1, pembimbing2DiajukanNidn: P2, fileTranskrip: FILE, fileTranskripName: "t.pdf", ...surat(yes) });
  const resubmit = (S, yes) => api("PATCH", `/pengajuan-disposisi-pembimbing/${S.disposisiId}/resubmit`, S.token, { noHp: "081234567891", ...surat(yes) });
  const approve = (S) => api("PATCH", `/pengajuan-disposisi-pembimbing/${S.disposisiId}/review`, kToken[S.prodi], { status: "APPROVED", pembimbing1DitapkanNidn: P1, pembimbing2DitapkanNidn: P2, syaratTranskrip: true });
  const submitSk = (S) => api("POST", `/sk-penelitian/${S.outlineId}/submit`, S.token, {});
  const verify = (S) => api("PATCH", `/sk-penelitian/${S.outlineId}/verify`, sekToken, { action: "VERIFY" });

  // steps(i): [{ S, prepare?, act }] for round i, sent together. allowed: statuses an answer may have
  // besides success (two SKs can't both get the number they printed: the second is told to check again).
  async function scenario(name, steps, { rounds = ROUNDS, allowed = [], after } = {}) {
    section(name);
    const students = steps(0).map((s) => s.S);
    const totals = { name, sent: 0, deadlocks: 0 };
    const unexpected = [];
    const duplicates = [];
    let afterOk = true;
    for (let i = 0; i < rounds; i++) {
      for (const S of students) await reset(S);
      const now = steps(i);
      for (const s of now) if (s.prepare) await s.prepare(s.S);
      const logStart = serverLog().length;
      const res = await Promise.all(now.map((s) => s.act(s.S)));
      await new Promise((r) => setTimeout(r, 50));
      totals.sent += res.length;
      totals.deadlocks += (serverLog().slice(logStart).match(/code: 'ER_LOCK_DEADLOCK'/g) ?? []).length;
      unexpected.push(...res.filter((r) => r.status >= 300 && !allowed.includes(r.status)));
      for (const sql of [
        `SELECT nomor_sk_surat_pengantar n FROM pengajuan_disposisi_pembimbing WHERE nomor_sk_surat_pengantar IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1`,
        `SELECT nomor_surat n FROM pengajuan_sk_penelitian WHERE nomor_surat IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1`,
      ]) duplicates.push(...(await q(sql)).map((r) => r.n));
      if (after && !(await after(now, res))) afterOk = false;
    }
    for (const S of students) await reset(S);
    summary.push(totals);
    check("nobody is refused by a deadlock", totals.deadlocks === 0, totals);
    check("every answer is the expected one", unexpected.length === 0, unexpected.slice(0, 3));
    check("no letter number is used twice", duplicates.length === 0, duplicates);
    if (after) check("the rows written match the answers", afterOk);
  }

  const numbered = async (S) => Boolean((await one(`SELECT nomor_sk_surat_pengantar n FROM pengajuan_disposisi_pembimbing WHERE outline_id = ?`, [S.outlineId]))?.n);
  const numbersMatch = (wants) => async (now) => {
    for (const [i, s] of now.entries()) if ((await numbered(s.S)) !== wants(i)) return false;
    return true;
  };
  const oneKartuEach = async (now) => {
    for (const { S } of now) {
      const row = await one(
        `SELECT COUNT(DISTINCT k.id) kartu, COUNT(st.id) stage FROM kartu_konsultasi_outline k
         LEFT JOIN konsultasi_outline_stage st ON st.kartu_konsultasi_outline_id = k.id WHERE k.outline_id = ?`,
        [S.outlineId],
      );
      if (Number(row.kartu) !== 1 || Number(row.stage) !== 1) return false;
    }
    return true;
  };
  const needRevision = (S) => disposisi(S, "NEED_REVISION");
  const submitted = (S) => disposisi(S, "SUBMITTED");

  // ---------- disposisi ----------
  await scenario("create: nobody needs a surat pengantar", () => inf.map((S) => ({ S, act: (s) => create(s, false) })), { after: numbersMatch(() => false) });
  await scenario("create: everyone needs a surat pengantar", () => inf.map((S) => ({ S, act: (s) => create(s, true) })), { after: numbersMatch(() => true) });
  await scenario("create: half of them need a surat pengantar", () => inf.map((S, i) => ({ S, act: (s) => create(s, i % 2 === 0) })), { after: numbersMatch((i) => i % 2 === 0) });
  await scenario("create: two prodi, everyone needs a surat pengantar", () => mixedProdi.map((S) => ({ S, act: (s) => create(s, true) })), { after: numbersMatch(() => true) });
  await scenario("resubmit: everyone newly ticks surat pengantar", () => inf.map((S) => ({ S, prepare: needRevision, act: (s) => resubmit(s, true) })), { after: numbersMatch(() => true) });
  await scenario("resubmit: half of them newly tick surat pengantar", () => inf.map((S, i) => ({ S, prepare: needRevision, act: (s) => resubmit(s, i % 2 === 0) })), { after: numbersMatch((i) => i % 2 === 0) });
  await scenario("resubmit: two prodi, everyone newly ticks surat pengantar", () => mixedProdi.map((S) => ({ S, prepare: needRevision, act: (s) => resubmit(s, true) })), { after: numbersMatch(() => true) });
  await scenario("Kaprodi approves six students", () => inf.map((S) => ({ S, prepare: submitted, act: approve })), { after: oneKartuEach });
  await scenario("Kaprodi of two prodi approve", () => mixedProdi.map((S) => ({ S, prepare: submitted, act: approve })), { after: oneKartuEach });
  await scenario("create, resubmit and approve together", () => [
    { S: inf[0], act: (s) => create(s, true) },
    { S: inf[1], act: (s) => create(s, false) },
    { S: inf[2], prepare: needRevision, act: (s) => resubmit(s, true) },
    { S: inf[3], prepare: needRevision, act: (s) => resubmit(s, true) },
    { S: inf[4], prepare: submitted, act: approve },
    { S: inf[5], prepare: submitted, act: approve },
  ]);

  // ---------- SK Penulisan ----------
  await q(`UPDATE outline_submission_period SET open_at = DATE_SUB(NOW(), INTERVAL 3 DAY), close_at = DATE_SUB(NOW(), INTERVAL 2 DAY)`);
  await q(`UPDATE outline_submission_period SET close_at = DATE_ADD(NOW(), INTERVAL 30 DAY) ORDER BY id DESC LIMIT 1`);
  const fiveFiles = async (now) => {
    for (const { S } of now) {
      const row = await one(
        `SELECT sk.status, COUNT(f.id) files, COUNT(DISTINCT f.file_type) types FROM pengajuan_sk_penelitian sk
         LEFT JOIN pengajuan_sk_penelitian_files f ON f.pengajuan_sk_penelitian_id = sk.id WHERE sk.outline_id = ? GROUP BY sk.id`,
        [S.outlineId],
      );
      if (row.status !== "SUBMITTED" || Number(row.files) !== 5 || Number(row.types) !== 5) return false;
    }
    return true;
  };
  await scenario("six students submit their SK", () => inf.map((S) => ({ S, prepare: skDraft, act: submitSk })), { after: fiveFiles });
  const issued = async (S) => {
    const row = await one(
      `SELECT sk.status, sk.nomor_surat, (SELECT COUNT(*) FROM skripsi s WHERE s.outline_id = sk.outline_id) skripsi,
              (SELECT COUNT(*) FROM pengajuan_sk_penelitian_files f WHERE f.pengajuan_sk_penelitian_id = sk.id AND f.source = 'GENERATED') files
       FROM pengajuan_sk_penelitian sk WHERE sk.outline_id = ?`,
      [S.outlineId],
    );
    if (row.status === "COMPLETED") return row.nomor_surat && Number(row.skripsi) === 1 && Number(row.files) === 2 ? "complete" : "partial";
    return !row.nomor_surat && Number(row.skripsi) === 0 && Number(row.files) === 0 ? "untouched" : "partial";
  };
  const skMatches = async (now, res) => {
    let verified = 0;
    for (const [i, s] of now.entries()) {
      if (s.act !== verify) continue;
      const want = res[i].status === 200 ? "complete" : "untouched";
      if ((await issued(s.S)) !== want) return false;
      if (want === "complete") verified++;
    }
    return verified >= 1;
  };
  await scenario("Sekretariat verifies six SKs of one prodi", () => inf.map((S) => ({ S, prepare: skReady, act: verify })), { allowed: [409], after: skMatches });
  await scenario("Sekretariat verifies SKs of two prodi", () => mixedProdi.map((S) => ({ S, prepare: skReady, act: verify })), { allowed: [409], after: skMatches });
  await scenario("SK VERIFY while disposisi are sent in the same prodi", () => [
    { S: inf[0], prepare: skReady, act: verify },
    { S: inf[1], prepare: skReady, act: verify },
    ...inf.slice(2).map((S, i) => ({
      S,
      // Rendering takes a while, so these are spread out to meet the VERIFY transactions.
      act: async (s) => {
        await new Promise((r) => setTimeout(r, 1200 + i * 500));
        return create(s, true);
      },
    })),
  ], { allowed: [409], after: skMatches });
}
