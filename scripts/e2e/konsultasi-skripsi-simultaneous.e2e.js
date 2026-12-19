// E2E test for Konsultasi Skripsi with six students acting at the same moment: uploads, Lanjut / Perlu Revisi of
// Pembimbing 2, Diterima / Perlu Revisi of Pembimbing 1, and the last acceptance (Bab 5, Bab 3 for Bisnis Digital,
// which also creates the Sidang draft and its system files). Nobody may be refused by a deadlock or any 500.
// Runs ONLY against a copy of the dev DB (it refuses the DB_NAME of .env). See README.md.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");
const ROOT = path.resolve(__dirname, "../..");
const dotenv = require("dotenv");
const NORMAL_DB = dotenv.parse(fs.readFileSync(path.join(ROOT, ".env"))).DB_NAME;
dotenv.config({ path: path.join(ROOT, ".env"), quiet: true });
const mysql = require("mysql2/promise");
const jwt = require("jsonwebtoken");
const { hasSignature } = require(path.join(ROOT, "src/utils/signature"));

const PORT = Number(process.env.E2E_PORT ?? 3101);
const BASE = `http://127.0.0.1:${PORT}`;
const ROUNDS = Number(process.env.E2E_ROUNDS ?? 10);
if (process.env.DB_NAME === NORMAL_DB || !/e2e/i.test(process.env.DB_NAME ?? "")) throw new Error("copy only");

const INF = 7;
const BD = 9;
const FILE = Buffer.from("%PDF-1.4\n% e2e\n%%EOF").toString("base64");
const CH = ["BAB_1", "BAB_2", "BAB_3", "BAB_4", "BAB_5"];

function signaturePng() {
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out; };
  const [w, h] = [160, 60]; const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 25; y < 35; y++) for (let x = 20; x < 140; x++) raw[y * (w * 4 + 1) + 1 + x * 4 + 3] = 255;
  return "data:image/png;base64," + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

let pass = 0, fail = 0;
const failures = [], summary = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  PASS ${name}`); } else { fail++; const d = (detail === undefined ? "" : JSON.stringify(detail)).slice(0, 1500); failures.push(`${name} :: ${d}`); console.log(`  FAIL ${name}  ${d}`); }
  return !!cond;
}
const section = (t) => console.log(`\n== ${t}`);
let count500 = 0;
let pool, server = null, serverLog = () => "";
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0] ?? null;
const insert = async (table, row) => (await q(`INSERT INTO ${table} SET ?`, [row])).insertId;

async function tokenFor(userId) {
  const roles = (await q(`SELECT DISTINCT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND ur.is_active = 1 AND r.is_active = 1`, [userId])).map((r) => r.code);
  return jwt.sign({ sub: String(userId), roles, userType: roles.includes("STUDENT") ? "STUDENT" : "LECTURER" }, process.env.JWT_SECRET, { expiresIn: "2h" });
}
async function api(method, url, token, body) {
  const res = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => null);
  if (res.status === 500) count500++;
  return { status: res.status, message: json?.message, data: json?.data };
}
async function startServer() {
  const proc = spawn(process.execPath, ["src/simsi.js"], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), SMTP_HOST: "127.0.0.1", SMTP_PORT: "1", SMTP_SECURE: "false" }, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; proc.stdout.on("data", (d) => (log += d)); proc.stderr.on("data", (d) => (log += d)); serverLog = () => log;
  for (let i = 0; i < 180 && proc.exitCode === null; i++) { if ((await fetch(BASE + "/health").catch(() => null))?.ok) return proc; await new Promise((r) => setTimeout(r, 500)); }
  proc.kill(); throw new Error("backend did not start:\n" + log);
}

(async () => {
  try {
    if (await fetch(BASE + "/health").catch(() => null)) throw new Error(`port ${PORT} in use`);
    pool = mysql.createPool({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, connectionLimit: 3, dateStrings: true });
    const fks = await one(`SELECT COUNT(*) n FROM information_schema.referential_constraints WHERE constraint_schema = DATABASE()`);
    if (!Number(fks.n)) throw new Error("no foreign keys");
    server = await startServer();
    await run();
  } catch (err) { fail++; failures.push("UNCAUGHT :: " + (err.stack || err)); console.log("UNCAUGHT", err); }
  finally {
    if (server) server.kill();
    if (pool) await pool.end();
    section(`summary (${ROUNDS} rounds each)`);
    summary.forEach((s) => console.log(`  ${s.deadlocks ? "DEADLOCK" : "ok      "} ${s.name}: ${s.deadlocks} of ${s.sent} refused by a deadlock, ${s.other} other non-success`));
    console.log(`\n${pass} passed, ${fail} failed`);
    if (failures.length) console.log("\nFailures:\n" + failures.map((f) => " - " + f).join("\n"));
    process.exit(fail ? 1 : 0);
  }
})();

async function run() {
  section("fixtures");
  const userWithRole = async (code, where = "1 = 1", params = []) => (await one(`SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = ? WHERE u.is_active = 1 AND ${where} ORDER BY u.id LIMIT 1`, [code, ...params]))?.id;
  const dosen = (await q(`SELECT b.dosen_nidn nidn, m.dsnTtd ttd FROM dosen_bimbing_prodi b JOIN widya_miko.m_dosen m ON m.dsnId = b.dosen_nidn WHERE b.program_studi_id = ? AND b.dosen_nidn IN (SELECT dosen_nidn FROM dosen_bimbing_prodi WHERE program_studi_id = ?) ORDER BY b.dosen_nidn`, [INF, BD])).filter((d) => hasSignature(d.ttd));
  const withAccount = [];
  for (const d of dosen) if (await userWithRole("PEMBIMBING", "u.nidn = ?", [d.nidn])) withAccount.push(d.nidn);
  if (!check("two pembimbing for INF and BD", withAccount.length >= 2)) throw new Error("fixtures");
  const [P1, P2] = withAccount;
  const u1 = await userWithRole("PEMBIMBING", "u.nidn = ?", [P1]);
  const u2 = await userWithRole("PEMBIMBING", "u.nidn = ?", [P2]);
  const t1 = await tokenFor(u1), t2 = await tokenFor(u2);
  const studentRole = (await one(`SELECT id FROM roles WHERE code = 'STUDENT'`)).id;
  const signature = signaturePng();
  await q(`UPDATE sidang_submission_period SET close_at = DATE_ADD(NOW(), INTERVAL 30 DAY) WHERE id = 4`);

  async function createStudent(npm, prodi) {
    const seminar = prodi === BD;
    await insert("mahasiswa", { npm, nama: `E2E KS ${npm}`, sks: 144, program_studi_id: prodi, tahap_tugas_akhir: seminar ? "SEMINAR_BISNIS_DIGITAL" : "SKRIPSI" });
    const uid = await insert("users", { username: npm, npm, is_active: 1, signature_image: signature });
    await insert("user_roles", { user_id: uid, role_id: studentRole, program_studi_id: prodi, is_active: 1 });
    const judul = `Sistem Informasi ${npm}`;
    const outlineId = await insert("outline", { npm, judul, status: "ACCEPTED", program_studi_id: prodi, pembimbing1_nidn: P1, pembimbing2_nidn: P2 });
    const jenis = seminar ? "SEMINAR_BISNIS_DIGITAL" : "SKRIPSI";
    const skId = await insert("pengajuan_sk_penelitian", { outline_id: outlineId, status: "COMPLETED", jenis_sk: jenis, nomor_surat: `9${npm.slice(-2)}/UWDP-FTI/X/${seminar ? "Skep-BD701" : "Skep-Skripsi"}/XII/2026`, verified_at: new Date(), completed_at: new Date(), submitted_at: new Date() });
    for (const ft of ["SK_PENUNJUKAN_PEMBIMBING", "SURAT_PENYELESAIAN_SKRIPSI"]) await insert("pengajuan_sk_penelitian_files", { pengajuan_sk_penelitian_id: skId, file_type: ft, file_name: `${ft}.pdf`, mime_type: "application/pdf", file_content: FILE, source: "GENERATED", status: "VERIFIED" });
    const skripsiId = await insert("skripsi", { npm, outline_id: outlineId, judul, status: "IN_PROGRESS", jalur: jenis, program_studi_id: prodi, pembimbing1_nidn: P1, pembimbing2_nidn: P2 });
    return { npm, uid, prodi, seminar, skripsiId, token: await tokenFor(uid) };
  }
  const inf = [], bd = [];
  for (let i = 1; i <= 6; i++) inf.push(await createStudent(`E2E009${i}`, INF));
  for (let i = 1; i <= 6; i++) bd.push(await createStudent(`E2E008${i}`, BD));

  async function reset(S) {
    const ps = "(SELECT id FROM pengajuan_sidang WHERE skripsi_id = ?)";
    const st = "(SELECT st.id FROM konsultasi_skripsi_stage st JOIN kartu_konsultasi_skripsi k ON k.id = st.kartu_konsultasi_skripsi_id WHERE k.skripsi_id = ?)";
    for (const [table, where] of [
      ["pengajuan_sidang_files", `pengajuan_sidang_id IN ${ps}`],
      ["pengajuan_sidang_kaprodi", `pengajuan_sidang_id IN ${ps}`],
      ["pengajuan_sidang", "skripsi_id = ?"],
      ["konsultasi_skripsi_review_file", `konsultasi_skripsi_review_id IN (SELECT id FROM konsultasi_skripsi_review WHERE konsultasi_skripsi_stage_id IN ${st})`],
      ["konsultasi_skripsi_review", `konsultasi_skripsi_stage_id IN ${st}`],
      ["konsultasi_skripsi_submission", `konsultasi_skripsi_stage_id IN ${st}`],
      ["konsultasi_skripsi_stage", "kartu_konsultasi_skripsi_id IN (SELECT id FROM kartu_konsultasi_skripsi WHERE skripsi_id = ?)"],
      ["kartu_konsultasi_skripsi", "skripsi_id = ?"],
    ]) await q(`DELETE FROM ${table} WHERE ${where}`, [S.skripsiId]);
    await q(`UPDATE skripsi SET status = 'IN_PROGRESS', completed_at = NULL WHERE id = ?`, [S.skripsiId]);
  }

  // Kartu with every Bab before `bab` finished (P2 CONTINUE + P1 ACCEPTED), then the given state of `bab`.
  async function kartu(S, bab, state) {
    S.kartuId = await insert("kartu_konsultasi_skripsi", { skripsi_id: S.skripsiId });
    const stage = async (chapter, name, status, uploads, finishedDecision) => {
      const id = await insert("konsultasi_skripsi_stage", { kartu_konsultasi_skripsi_id: S.kartuId, chapter_group: chapter, stage: name, pembimbing_nidn: name === "PEMBIMBING_1" ? P1 : P2, current_status: status, current_submission_no: uploads, started_at: new Date(), finished_at: finishedDecision ? new Date() : null });
      for (let n = 1; n <= uploads; n++) {
        await insert("konsultasi_skripsi_submission", { konsultasi_skripsi_stage_id: id, submission_no: n, file_content: FILE, file_name: `bab-${n}.pdf`, submitted_by_user_id: S.uid });
        const reviewed = finishedDecision || status === "NEED_REVISION";
        if (reviewed) await insert("konsultasi_skripsi_review", { konsultasi_skripsi_stage_id: id, submission_no: n, reviewer_user_id: name === "PEMBIMBING_1" ? u1 : u2, decision_status: finishedDecision ?? "NEED_REVISION", catatan_kartu: "Catatan", reviewed_at: new Date() });
      }
      return id;
    };
    for (const c of CH.slice(0, CH.indexOf(bab))) { await stage(c, "PEMBIMBING_2", "CONTINUE", 1, "CONTINUE"); await stage(c, "PEMBIMBING_1", "ACCEPTED", 1, "ACCEPTED"); }
    if (state === "P2_WAITING") S.s2 = await stage(bab, "PEMBIMBING_2", "WAITING_SUBMISSION", 0);
    if (state === "P2_REVISION") S.s2 = await stage(bab, "PEMBIMBING_2", "NEED_REVISION", 1);
    if (state === "P2_SUBMITTED") S.s2 = await stage(bab, "PEMBIMBING_2", "SUBMITTED", 1);
    if (state.startsWith("P1_")) {
      S.s2 = await stage(bab, "PEMBIMBING_2", "CONTINUE", 1, "CONTINUE");
      S.s1 = await stage(bab, "PEMBIMBING_1", state === "P1_WAITING" ? "WAITING_SUBMISSION" : "SUBMITTED", state === "P1_WAITING" ? 0 : 1);
    }
  }
  const prep = (bab, state) => (S) => kartu(S, bab, state);

  const upload = (S) => api("POST", `/skripsi-consultations/${S.skripsiId}/submissions`, S.token, { fileContent: FILE, fileName: "bab.pdf" });
  const review = (S, stage, decisionStatus) => api("POST", `/lecturer/skripsi-consultations/${S[stage]}/reviews`, stage === "s2" ? t2 : t1, { decisionStatus, catatanKartu: "Catatan & $& $' <b>" });
  const lanjut = (S) => review(S, "s2", "CONTINUE");
  const perluRevisi = (S) => review(S, "s2", "NEED_REVISION");
  const diterima = (S) => review(S, "s1", "ACCEPTED");
  const p1Revisi = (S) => review(S, "s1", "NEED_REVISION");

  async function written(S, act) {
    const stages = await q(`SELECT st.chapter_group c, st.stage s, st.current_status cs FROM konsultasi_skripsi_stage st WHERE st.kartu_konsultasi_skripsi_id = ?`, [S.kartuId]);
    if (act === diterima && S.final) {
      const k = await one(`SELECT is_completed c, file_content IS NOT NULL f FROM kartu_konsultasi_skripsi WHERE id = ?`, [S.kartuId]);
      const files = Number((await one(`SELECT COUNT(*) n FROM pengajuan_sidang_files f JOIN pengajuan_sidang p ON p.id = f.pengajuan_sidang_id WHERE p.skripsi_id = ?`, [S.skripsiId])).n);
      const ps = Number((await one(`SELECT COUNT(*) n FROM pengajuan_sidang WHERE skripsi_id = ?`, [S.skripsiId])).n);
      return Number(k.f) === 1 && ps === 1 && (S.seminar ? Number(k.c) === 0 && files === 2 : Number(k.c) === 1 && files === 3);
    }
    if (act === diterima) return stages.some((x) => x.s === "PEMBIMBING_2" && x.cs === "WAITING_SUBMISSION");
    if (act === lanjut) return stages.some((x) => x.s === "PEMBIMBING_1" && x.cs === "WAITING_SUBMISSION");
    if (act === perluRevisi || act === p1Revisi) return stages.some((x) => x.cs === "NEED_REVISION");
    return stages.some((x) => x.cs === "SUBMITTED");
  }

  async function scenario(name, steps, { rounds = ROUNDS } = {}) {
    if (process.env.CASE && !new RegExp(process.env.CASE).test(name)) return;
    section(name);
    const students = [...new Set(steps(0).map((s) => s.S))];
    const totals = { name, sent: 0, deadlocks: 0, other: 0 };
    const unexpected = [];
    let rowsOk = true;
    for (let i = 0; i < rounds; i++) {
      for (const S of students) await reset(S);
      const now = steps(i);
      for (const s of now) { s.S.final = !!s.final; await s.prepare(s.S); }
      const logStart = serverLog().length;
      const res = await Promise.all(now.map((s) => s.act(s.S)));
      await new Promise((r) => setTimeout(r, 50));
      totals.sent += res.length;
      totals.deadlocks += (serverLog().slice(logStart).match(/ER_LOCK_DEADLOCK/g) ?? []).length;
      const bad = res.filter((r) => r.status >= 300);
      totals.other += bad.length;
      unexpected.push(...bad);
      for (const [j, s] of now.entries()) if (res[j].status < 300 && !(await written(s.S, s.act))) rowsOk = false;
    }
    for (const S of students) await reset(S);
    summary.push(totals);
    check("nobody is refused by a deadlock", totals.deadlocks === 0, totals);
    check("every answer is a success", unexpected.length === 0, unexpected.slice(0, 3));
    check("the rows written match the answers", rowsOk);
  }
  const alt = (i, j, a, b) => ((i + j) % 2 ? a : b);
  const mid = (i) => CH[1 + (i % 3)]; // Bab 2-4

  await scenario("six first uploads for Pembimbing 2", (i) => inf.map((S) => ({ S, prepare: prep(mid(i), "P2_WAITING"), act: upload })));
  await scenario("six Lanjut", (i) => inf.map((S) => ({ S, prepare: prep(mid(i), "P2_SUBMITTED"), act: lanjut })));
  await scenario("six Diterima of a middle Bab", (i) => inf.map((S) => ({ S, prepare: prep(mid(i), "P1_SUBMITTED"), act: diterima })));
  await scenario("uploads and Lanjut of neighbouring students", (i) => inf.map((S, j) => alt(i, j, { S, prepare: prep(mid(i), "P2_WAITING"), act: upload }, { S, prepare: prep(mid(i), "P2_SUBMITTED"), act: lanjut })));
  await scenario("uploads for Pembimbing 1 and Diterima", (i) => inf.map((S, j) => alt(i, j, { S, prepare: prep(mid(i), "P1_WAITING"), act: upload }, { S, prepare: prep(mid(i), "P1_SUBMITTED"), act: diterima })));
  await scenario("revised uploads, Lanjut, Perlu Revisi (P2 and P1)", (i) =>
    inf.map((S, j) => [{ S, prepare: prep(mid(i), "P2_REVISION"), act: upload }, { S, prepare: prep(mid(i), "P2_SUBMITTED"), act: lanjut }, { S, prepare: prep(mid(i), "P2_SUBMITTED"), act: perluRevisi }, { S, prepare: prep(mid(i), "P1_SUBMITTED"), act: p1Revisi }][(i + j) % 4]));
  await scenario("BD: uploads and Lanjut in Bab 1-3", (i) => bd.map((S, j) => alt(i, j, { S, prepare: prep(CH[i % 3], "P2_WAITING"), act: upload }, { S, prepare: prep(CH[i % 3], "P2_SUBMITTED"), act: lanjut })));
  await scenario("six last acceptances, INF Bab 5", () => inf.map((S) => ({ S, prepare: prep("BAB_5", "P1_SUBMITTED"), act: diterima, final: true })), { rounds: Math.min(ROUNDS, 6) });
  await scenario("six last acceptances, BD Bab 3", () => bd.map((S) => ({ S, prepare: prep("BAB_3", "P1_SUBMITTED"), act: diterima, final: true })), { rounds: Math.min(ROUNDS, 6) });
  await scenario("last acceptances mixed INF and BD", () => [0, 1, 2].flatMap((k) => [{ S: inf[k], prepare: prep("BAB_5", "P1_SUBMITTED"), act: diterima, final: true }, { S: bd[k], prepare: prep("BAB_3", "P1_SUBMITTED"), act: diterima, final: true }]), { rounds: Math.min(ROUNDS, 6) });

  section("whole run");
  const errors = serverLog().match(/\[error [A-Z0-9]+\][^\n]*/g) ?? [];
  if (errors.length) console.log(errors.join("\n"));
  check("no 500 in the whole run", count500 === 0 && errors.length === 0, { count500, errors: errors.slice(0, 5) });
}
