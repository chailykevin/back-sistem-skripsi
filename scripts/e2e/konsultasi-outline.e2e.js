// E2E test for Konsultasi Outline: the normal path with title change proposals, reviewer files, access
// and bad input, an ended attempt, and several students acting at the same moment (no MySQL deadlock).
// Runs ONLY against a copy of the dev DB (it refuses the DB_NAME of .env). See README.md.
//   node scripts/e2e/snapshot.js backup <copy with "e2e" in its name>
//   DB_NAME=<copy> node scripts/e2e/konsultasi-outline.e2e.js
// E2E_ROUNDS (default 8): how often each same-moment case is repeated; a deadlock needs the right timing.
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
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, message: json?.message, data: json?.data };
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
    await insert("mahasiswa", { npm, nama: `E2E Konsultasi ${npm}`, sks: 144, program_studi_id: prodi, tahap_tugas_akhir: "SKRIPSI" });
    const uid = await insert("users", { username: npm, npm, is_active: 1, signature_image: signature });
    await insert("user_roles", { user_id: uid, role_id: studentRole, program_studi_id: prodi, is_active: 1 });
    const outlineId = await insert("outline", { npm, judul: `Sistem Informasi ${npm}`, status: "ACCEPTED", program_studi_id: prodi });
    return { npm, uid, prodi, outlineId, token: await tokenFor(uid) };
  }
  const inf = [];
  for (let i = 1; i <= 6; i++) inf.push(await createStudent(`E2E005${i}`, INF));
  const other = await createStudent("E2E0061", BD);

  // ---------- state before each round ----------
  async function reset(S) {
    const disposisi = "(SELECT id FROM pengajuan_disposisi_pembimbing WHERE outline_id = ?)";
    for (const [table, where] of [
      ["pengakhiran_skripsi", "outline_id = ?"],
      ["usulan_perubahan_judul", "outline_id = ?"],
      ["skripsi", "outline_id = ?"],
      ["pengajuan_sk_penelitian_files", "pengajuan_sk_penelitian_id IN (SELECT id FROM pengajuan_sk_penelitian WHERE outline_id = ?)"],
      ["pengajuan_sk_penelitian", "outline_id = ?"],
      ["konsultasi_outline_submission", "konsultasi_outline_stage_id IN (SELECT st.id FROM konsultasi_outline_stage st JOIN kartu_konsultasi_outline k ON k.id = st.kartu_konsultasi_outline_id WHERE k.outline_id = ?)"],
      ["konsultasi_outline_review", "konsultasi_outline_stage_id IN (SELECT st.id FROM konsultasi_outline_stage st JOIN kartu_konsultasi_outline k ON k.id = st.kartu_konsultasi_outline_id WHERE k.outline_id = ?)"],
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

  const pembimbingUser = (nidn) => userWithRole("PEMBIMBING", "u.nidn = ?", [nidn]);
  const u2 = await pembimbingUser(P2);
  const t1 = await tokenFor(await pembimbingUser(P1));
  const t2 = await tokenFor(u2);
  const pdfDir = process.env.E2E_PDF_DIR;
  if (pdfDir) fs.mkdirSync(pdfDir, { recursive: true });
  const savePdf = (name, base64) => pdfDir && fs.writeFileSync(path.join(pdfDir, name), Buffer.from(base64, "base64"));

  // The SK window is the newest outline_submission_period row, every other one is closed.
  await q(`UPDATE outline_submission_period SET open_at = DATE_SUB(NOW(), INTERVAL 3 DAY), close_at = DATE_SUB(NOW(), INTERVAL 2 DAY)`);
  const skWindow = (open) => q(`UPDATE outline_submission_period SET close_at = DATE_ADD(NOW(), INTERVAL ? DAY) ORDER BY id DESC LIMIT 1`, [open ? 30 : -2]);

  // ---------- state ----------
  // Disposisi approved, kartu and Pembimbing 2 stage as Kaprodi's approval leaves them; options put the
  // Pembimbing 2 stage in another status (with that many uploads) or open the Pembimbing 1 stage.
  async function kartu(S, { p2 = "WAITING_SUBMISSION", uploads2 = 0, p1 = null, uploads1 = 0 } = {}) {
    await disposisi(S, "APPROVED", { pembimbing1_ditetapkan_nidn: P1, pembimbing2_ditetapkan_nidn: P2 });
    await insert("pengajuan_disposisi_pembimbing_file", { pengajuan_disposisi_pembimbing_id: S.disposisiId, file_type: "PENGAJUAN_DISPOSISI_PEMBIMBING", file_content: FILE, file_name: "formulir.pdf" });
    await q(`UPDATE outline SET pembimbing1_nidn = ?, pembimbing2_nidn = ?, judul = ? WHERE id = ?`, [P1, P2, `Sistem Informasi ${S.npm}`, S.outlineId]);
    S.kartuId = await insert("kartu_konsultasi_outline", { outline_id: S.outlineId });
    const stage = async (name, nidn, status, uploads, finished) => {
      const id = await insert("konsultasi_outline_stage", {
        kartu_konsultasi_outline_id: S.kartuId, stage: name, pembimbing_nidn: nidn, current_status: status,
        current_submission_no: uploads, finished_at: finished ? new Date() : null,
      });
      for (let n = 1; n <= uploads; n++) {
        await insert("konsultasi_outline_submission", { konsultasi_outline_stage_id: id, submission_no: n, file_outline: FILE, file_outline_name: `outline-${n}.pdf`, submitted_by_user_id: S.uid });
        const reviewed = n < uploads || status === "NEED_REVISION" || finished;
        if (reviewed) await insert("konsultasi_outline_review", { konsultasi_outline_stage_id: id, submission_no: n, reviewer_user_id: u2, decision_status: finished && n === uploads ? "CONTINUE" : "NEED_REVISION", catatan_kartu: "Catatan" });
      }
      return id;
    };
    S.s2 = p1 ? await stage("PEMBIMBING_2", P2, "CONTINUE", Math.max(1, uploads2), true) : await stage("PEMBIMBING_2", P2, p2, uploads2, false);
    S.s1 = p1 ? await stage("PEMBIMBING_1", P1, p1, uploads1, false) : null;
  }
  const waitingP2 = (S) => kartu(S);
  const submittedP2 = (S) => kartu(S, { p2: "SUBMITTED", uploads2: 1 });
  const revisionP2 = (S) => kartu(S, { p2: "NEED_REVISION", uploads2: 1 });
  const waitingP1 = (S) => kartu(S, { p1: "WAITING_SUBMISSION" });
  const submittedP1 = (S) => kartu(S, { p1: "SUBMITTED", uploads1: 1 });
  const submitted = (S) => disposisi(S, "SUBMITTED");

  // ---------- actions ----------
  const upload = (S, extra = {}) => api("POST", `/outline-consultations/me/${S.outlineId}/submissions`, S.token, { fileOutline: FILE, fileOutlineName: "outline.pdf", ...extra });
  const uploadWithTitle = (S, judul = "Judul Baru Usulan") => upload(S, { judulUsulan: `${judul} ${S.npm}`, alasanPerubahanJudul: "Ruang lingkup berubah" });
  // The note carries characters that broke template filling before ($&, $').
  const review = (S, stage, decisionStatus, extra = {}) =>
    api("POST", `/lecturer/outline-consultations/${S[stage]}/reviews`, stage === "s2" ? t2 : t1, { decisionStatus, catatanKartu: "Catatan & $& $' <b>", ...extra });
  const lanjut = (S) => review(S, "s2", "CONTINUE");
  const perluRevisi = (S) => review(S, "s2", "NEED_REVISION");
  const diterima = (S) => review(S, "s1", "ACCEPTED");
  const approve = (S) => api("PATCH", `/pengajuan-disposisi-pembimbing/${S.disposisiId}/review`, kToken[S.prodi], { status: "APPROVED", pembimbing1DitapkanNidn: P1, pembimbing2DitapkanNidn: P2, syaratTranskrip: true });
  const findP1Stage = async (S) => (S.s1 = (await one(`SELECT id FROM konsultasi_outline_stage WHERE kartu_konsultasi_outline_id = ? AND stage = 'PEMBIMBING_1'`, [S.kartuId]))?.id);
  const judulOf = async (S) => (await one(`SELECT judul FROM outline WHERE id = ?`, [S.outlineId])).judul;
  const countOf = async (sql, params) => Number((await one(sql, params)).n);
  const statuses = (res) => res.map((r) => r.status).sort().join();

  // What the database must show after an action that answered with success.
  async function written(S, act) {
    const stages = await q(
      `SELECT st.stage, st.current_status, (SELECT COUNT(*) FROM konsultasi_outline_submission s WHERE s.konsultasi_outline_stage_id = st.id) uploads
       FROM konsultasi_outline_stage st JOIN kartu_konsultasi_outline k ON k.id = st.kartu_konsultasi_outline_id WHERE k.outline_id = ?`,
      [S.outlineId],
    );
    const p2 = stages.find((s) => s.stage === "PEMBIMBING_2");
    const p1 = stages.find((s) => s.stage === "PEMBIMBING_1");
    if (act === approve) return stages.length === 1 && p2.current_status === "WAITING_SUBMISSION";
    if (act === lanjut) return p2.current_status === "CONTINUE" && p1?.current_status === "WAITING_SUBMISSION";
    if (act === perluRevisi) return p2.current_status === "NEED_REVISION" && !p1;
    if (act === diterima) {
      const k = await one(`SELECT is_completed c, file_content IS NOT NULL f FROM kartu_konsultasi_outline WHERE outline_id = ?`, [S.outlineId]);
      const sk = await countOf(`SELECT COUNT(*) n FROM pengajuan_sk_penelitian_files f JOIN pengajuan_sk_penelitian s ON s.id = f.pengajuan_sk_penelitian_id WHERE s.outline_id = ?`, [S.outlineId]);
      return Number(k.c) === 1 && Number(k.f) === 1 && sk === 5;
    }
    const active = p1 ?? p2;
    return active.current_status === "SUBMITTED" && Number(active.uploads) >= 1;
  }

  // steps(i): [{ S, prepare?, act }] for round i, sent together.
  async function scenario(name, steps, { rounds = ROUNDS } = {}) {
    if (process.env.CASE && !new RegExp(process.env.CASE).test(name)) return;
    section(name);
    const students = steps(0).map((s) => s.S);
    const totals = { name, sent: 0, deadlocks: 0 };
    const unexpected = [];
    let rowsOk = true;
    for (let i = 0; i < rounds; i++) {
      for (const S of students) await reset(S);
      const now = steps(i);
      for (const s of now) if (s.prepare) await s.prepare(s.S);
      const logStart = serverLog().length;
      const res = await Promise.all(now.map((s) => s.act(s.S)));
      await new Promise((r) => setTimeout(r, 50));
      totals.sent += res.length;
      totals.deadlocks += (serverLog().slice(logStart).match(/code: 'ER_LOCK_DEADLOCK'/g) ?? []).length;
      unexpected.push(...res.filter((r) => r.status >= 300));
      for (const [j, s] of now.entries()) if (res[j].status < 300 && !(await written(s.S, s.act))) rowsOk = false;
    }
    for (const S of students) await reset(S);
    summary.push(totals);
    check("nobody is refused by a deadlock", totals.deadlocks === 0, totals);
    check("every answer is a success", unexpected.length === 0, unexpected.slice(0, 3));
    check("the rows written match the answers", rowsOk);
  }

  const [A, B, C, E] = inf;
  let r;
  let d;

  // ---------- 1. title change approved by both, SK window open ----------
  section("title change approved by both pembimbing, SK window open");
  await skWindow(true);
  await reset(A);
  await kartu(A);
  r = await upload(A, { judulUsulan: "abc", alasanPerubahanJudul: "x" });
  check("title of 3 characters 400", r.status === 400, r);
  r = await upload(A, { judulUsulan: "Judul yang cukup panjang" });
  check("title without a reason 400", r.status === 400, r);
  r = await upload(A, { judulUsulan: await judulOf(A), alasanPerubahanJudul: "x" });
  check("the same title 400", r.status === 400, r);
  r = await upload(A, { judulUsulan: "x".repeat(256), alasanPerubahanJudul: "x" });
  check("title of 256 characters 400", r.status === 400, r);
  check("refused uploads wrote nothing", (await countOf(`SELECT COUNT(*) n FROM konsultasi_outline_submission WHERE konsultasi_outline_stage_id = ?`, [A.s2])) === 0);
  r = await uploadWithTitle(A);
  check("upload with a title proposal 201", r.status === 201 && r.data.titleChangeId, r);
  r = await lanjut(A);
  check("Pembimbing 2 can't decide without a title decision 400", r.status === 400, r);
  r = await review(A, "s2", "CONTINUE", { titleDecision: "REJECT" });
  check("rejecting the title without a reason 400", r.status === 400, r);
  r = await review(A, "s2", "CONTINUE", { titleDecision: "APPROVE", titleCatatan: "Setuju" });
  check("Lanjut + approve the title 200", r.status === 200 && r.data.titleChangeStatus === "WAITING_PEMBIMBING_1", r);
  check("the title waits for Pembimbing 1", (await judulOf(A)) === `Sistem Informasi ${A.npm}`);
  await findP1Stage(A);
  r = await uploadWithTitle(A, "Judul Kedua");
  check("a second proposal while one is pending 409", r.status === 409, r);
  r = await upload(A);
  check("upload for Pembimbing 1 201", r.status === 201, r);
  d = (await api("GET", `/lecturer/outline-consultations/${A.s1}`, t1)).data;
  check("Pembimbing 1 is asked to decide the title", d?.pendingTitleChange?.status === "WAITING_PEMBIMBING_1", d?.pendingTitleChange);
  d = (await api("GET", `/lecturer/outline-consultations/${A.s2}`, t1)).data;
  check("not on the Pembimbing 2 stage page", d && d.pendingTitleChange === null, d?.pendingTitleChange);
  r = await diterima(A);
  check("Pembimbing 1 can't accept without a title decision 400", r.status === 400, r);
  await q(`UPDATE outline SET judul = 'Judul diubah di tempat lain' WHERE id = ?`, [A.outlineId]);
  r = await review(A, "s1", "ACCEPTED", { titleDecision: "APPROVE" });
  check("title changed since the proposal 409", r.status === 409, r);
  check("and nothing was written", Number((await one(`SELECT is_completed c FROM kartu_konsultasi_outline WHERE id = ?`, [A.kartuId])).c) === 0);
  await q(`UPDATE outline SET judul = ? WHERE id = ?`, [`Sistem Informasi ${A.npm}`, A.outlineId]);
  r = await review(A, "s1", "ACCEPTED", { titleDecision: "APPROVE" });
  check("Diterima + approve 200, SK submitted", r.status === 200 && r.data.titleChangeStatus === "APPROVED" && r.data.skPenelitian?.skippedReason === null, r);
  check("the outline has the new title", (await judulOf(A)) === `Judul Baru Usulan ${A.npm}`);
  const skFiles = await q(`SELECT f.file_type t, f.file_content c FROM pengajuan_sk_penelitian_files f JOIN pengajuan_sk_penelitian s ON s.id = f.pengajuan_sk_penelitian_id WHERE s.outline_id = ?`, [A.outlineId]);
  check("the SK has its 5 files", skFiles.length === 5, skFiles.map((f) => f.t));
  for (const f of skFiles) if (f.t === "HALAMAN_PERSETUJUAN" || f.t === "KARTU_KONSULTASI_OUTLINE") savePdf(`A-${f.t}.pdf`, f.c);
  const types = (await q(`SELECT type FROM notifications WHERE user_id = ? ORDER BY id`, [A.uid])).map((n) => n.type);
  check("the student was told each step", ["OUTLINE_TITLE_CHANGE_CONTINUE", "OUTLINE_CONSULTATION_CONTINUE", "OUTLINE_TITLE_CHANGE_APPROVED", "OUTLINE_CONSULTATION_ACCEPTED", "SK_PENELITIAN_AUTO_SUBMITTED"].every((t) => types.includes(t)), types);
  r = await upload(A);
  check("upload after the end 409", r.status === 409, r);
  r = await diterima(A);
  check("review after the end 409", r.status === 409, r);

  // ---------- 2. title rejected, review files, SK window closed ----------
  section("title rejected by Pembimbing 1, reviewer files, SK window closed");
  await skWindow(false);
  await reset(B);
  await kartu(B);
  await uploadWithTitle(B);
  r = await review(B, "s2", "NEED_REVISION", { titleDecision: "APPROVE", reviewFile: FILE, reviewFileName: "Catatan dosen.docx" });
  check("Perlu Revisi + approve the title + a reviewer file 200", r.status === 200 && r.data.hasReviewFile, r);
  d = (await api("GET", `/outline-consultations/me/${B.outlineId}`, B.token)).data;
  check("no second proposal while one is pending", d.canProposeTitleChange === false);
  const reviewId = d.reviews[0].id;
  for (const [who, token, want] of [
    ["the student", B.token, 200], ["Pembimbing 1", t1, 200], ["Pembimbing 2", t2, 200], ["Kaprodi of the prodi", kToken[INF], 200],
    ["Kaprodi of another prodi", kToken[BD], 403], ["another student", A.token, 403], ["Sekretariat", sekToken, 403],
  ]) {
    r = await api("GET", `/outline-consultations/reviews/${reviewId}/file`, token);
    check(`reviewer file: ${who} ${want}`, r.status === want, r.status);
  }
  d = (await api("GET", `/kaprodi/outline-consultations/${B.outlineId}`, kToken[INF])).data;
  check("the Kaprodi detail lists the reviewer file with its review id", d.logs.some((l) => l.id === reviewId && Number(l.has_review_file) === 1), d.logs);
  r = await upload(B);
  check("revision 201", r.status === 201, r);
  r = await lanjut(B);
  check("Lanjut needs no title decision once it waits on Pembimbing 1", r.status === 200, r);
  await findP1Stage(B);
  await upload(B);
  r = await review(B, "s1", "NEED_REVISION", { titleDecision: "REJECT", titleAlasanPenolakan: "Judul lama lebih tepat" });
  check("Pembimbing 1 rejects the title with Perlu Revisi", r.status === 200 && r.data.titleChangeStatus === "REJECTED", r);
  r = await uploadWithTitle(B, "Judul Ketiga");
  check("a new proposal after a rejection 201", r.status === 201, r);
  r = await review(B, "s1", "ACCEPTED", { titleDecision: "REJECT", titleAlasanPenolakan: "Tetap" });
  check("Diterima + reject, SK waits for the window", r.status === 200 && r.data.skPenelitian?.skippedReason === "period_closed", r);
  check("the old title is kept", (await judulOf(B)) === `Sistem Informasi ${B.npm}`);
  savePdf("B-KARTU_KONSULTASI_OUTLINE.pdf", (await one(`SELECT file_content c FROM kartu_konsultasi_outline WHERE id = ?`, [B.kartuId])).c);
  await skWindow(true);
  r = await api("POST", `/sk-penelitian/${B.outlineId}/init`, B.token, {});
  check("SK init once the window opens 201", r.status === 201, r);

  // ---------- 3. wrong person, bad input, double clicks ----------
  section("wrong person, bad input, double clicks");
  await reset(C);
  await submittedP2(C);
  for (const [who, token] of [["Pembimbing 1 on the Pembimbing 2 stage", t1], ["the student", C.token], ["Kaprodi", kToken[INF]]]) {
    r = await api("POST", `/lecturer/outline-consultations/${C.s2}/reviews`, token, { decisionStatus: "CONTINUE", catatanKartu: "x" });
    check(`review by ${who} refused`, [400, 403, 404].includes(r.status), r);
  }
  check("and nothing was written", (await countOf(`SELECT COUNT(*) n FROM konsultasi_outline_review WHERE konsultasi_outline_stage_id = ?`, [C.s2])) === 0);
  r = await api("POST", `/outline-consultations/me/${C.outlineId}/submissions`, other.token, { fileOutline: FILE, fileOutlineName: "outline.pdf" });
  check("upload to another student's outline 404", r.status === 404, r);
  for (const body of [
    { decisionStatus: "ACCEPTED", catatanKartu: "x" },
    { decisionStatus: "HALO", catatanKartu: "x" },
    { decisionStatus: "CONTINUE", catatanKartu: " " },
    { decisionStatus: "CONTINUE", catatanKartu: "x".repeat(5001) },
    { decisionStatus: "CONTINUE", catatanKartu: "x", reviewFile: FILE, reviewFileName: "virus.exe" },
    { decisionStatus: "CONTINUE", catatanKartu: "x", reviewFile: FILE },
  ]) {
    r = await api("POST", `/lecturer/outline-consultations/${C.s2}/reviews`, t2, body);
    check(`bad review 400: ${r.message}`, r.status === 400, r);
  }
  r = await api("GET", `/outline-consultations/me/${C.outlineId}`, other.token);
  check("another student's detail 403", r.status === 403, r);
  r = await api("GET", `/kaprodi/outline-consultations/${C.outlineId}`, kToken[BD]);
  check("Kaprodi of another prodi 404", r.status === 404, r);
  r = await Promise.all([lanjut(C), lanjut(C)]);
  check("double click Lanjut: 200 + 409", statuses(r) === "200,409", r);
  check("one Pembimbing 1 stage", (await countOf(`SELECT COUNT(*) n FROM konsultasi_outline_stage WHERE kartu_konsultasi_outline_id = ? AND stage = 'PEMBIMBING_1'`, [C.kartuId])) === 1);
  r = await Promise.all([upload(C), upload(C)]);
  check("double click upload: 201 + 409", statuses(r) === "201,409", r);
  await findP1Stage(C);
  r = await Promise.all([diterima(C), diterima(C)]);
  check("double click Diterima: 200 + 409", statuses(r) === "200,409", r);
  check("one SK", (await countOf(`SELECT COUNT(*) n FROM pengajuan_sk_penelitian WHERE outline_id = ?`, [C.outlineId])) === 1);

  // ---------- 4. ended while a file waits for review ----------
  section("Kaprodi ends the attempt while a file waits for review");
  await reset(E);
  await submittedP2(E);
  r = await api("POST", `/outlines/${E.outlineId}/akhiri`, kToken[INF], { alasan: "DIBATALKAN", catatan: "Mahasiswa mengundurkan diri" });
  check("Kaprodi ends it 201", r.status === 201, r);
  r = await lanjut(E);
  check("the review is refused 409", r.status === 409, r);
  const reviewList = (await api("GET", `/lecturer/outline-consultations`, t2)).data;
  const monitoring = (await api("GET", `/lecturer/outline-consultations/monitoring`, t2)).data;
  const pending = (await api("GET", `/lecturer/pending-actions`, t2)).data;
  check("not in 'Perlu Saya Review'", !reviewList.some((x) => x.npm === E.npm));
  check("'Perlu Saya Review' agrees with the badge", reviewList.length === pending.outlineConsultation, { list: reviewList.length, badge: pending.outlineConsultation });
  const row = monitoring.find((x) => x.npm === E.npm);
  check("monitoring keeps the row, marked ended and not reviewable", row && !row.can_review && row.diakhiri_alasan === "DIBATALKAN", row);
  d = (await api("GET", `/lecturer/outline-consultations/${E.s2}`, t2)).data;
  check("the review page says it ended", d?.kartu?.isEnded === true, d?.kartu);
  d = (await api("GET", `/outline-consultations/me/${E.outlineId}`, E.token)).data;
  check("the student page says it ended", d?.isEnded === true);
  d = (await api("GET", `/outline-consultations/me/${C.outlineId}`, C.token)).data;
  check("an active attempt is not marked ended", d?.isEnded === false);
  for (const S of [A, B, C, E]) await reset(S);

  // ---------- 5. several students at the same moment ----------
  await skWindow(true);
  await scenario("six first uploads for Pembimbing 2", () => inf.map((S) => ({ S, prepare: waitingP2, act: upload })));
  await scenario("six uploads with a title proposal", () => inf.map((S) => ({ S, prepare: waitingP2, act: uploadWithTitle })));
  await scenario("six Lanjut", () => inf.map((S) => ({ S, prepare: submittedP2, act: lanjut })));
  const alternate = (i, j, a, b) => ((i + j) % 2 ? a : b);
  await scenario("uploads and Lanjut of neighbouring students", (i) => inf.map((S, j) => alternate(i, j, { S, prepare: waitingP2, act: upload }, { S, prepare: submittedP2, act: lanjut })));
  await scenario("uploads with a title proposal and Lanjut", (i) => inf.map((S, j) => alternate(i, j, { S, prepare: waitingP2, act: uploadWithTitle }, { S, prepare: submittedP2, act: lanjut })));
  await scenario("revised uploads, Lanjut and Perlu Revisi", (i) =>
    inf.map((S, j) => [{ S, prepare: revisionP2, act: upload }, { S, prepare: submittedP2, act: lanjut }, { S, prepare: submittedP2, act: perluRevisi }][(i + j) % 3]));
  await scenario("uploads for Pembimbing 1 and Lanjut", (i) => inf.map((S, j) => alternate(i, j, { S, prepare: waitingP1, act: upload }, { S, prepare: submittedP2, act: lanjut })));
  await scenario("Kaprodi approvals, uploads and Lanjut", (i) =>
    inf.map((S, j) => [{ S, prepare: submitted, act: approve }, { S, prepare: waitingP2, act: upload }, { S, prepare: submittedP2, act: lanjut }][(i + j) % 3]), { rounds: Math.min(ROUNDS, 12) });
  await scenario("six final acceptances with the SK auto-submit", () => inf.map((S) => ({ S, prepare: submittedP1, act: diterima })), { rounds: Math.min(ROUNDS, 8) });

  const errors = serverLog().match(/\[error [A-Z0-9]+\][^\n]*/g) ?? [];
  check("no 500 in the whole run", errors.length === 0, errors.slice(0, 4));
}
