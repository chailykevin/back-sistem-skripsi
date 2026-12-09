// E2E test for the Kaprodi "Akhiri skripsi" feature (AKHIRI_SKRIPSI.md).
// Writes to the dev DB (SQL fixtures + real API writes): run backup first, restore after. See README.md.
//   node scripts/e2e/akhiri-skripsi.e2e.js
const path = require("path");
const { spawn } = require("child_process");
const ROOT = path.resolve(__dirname, "../..");
require(ROOT + "/node_modules/dotenv").config({ path: ROOT + "/.env", quiet: true });
const mysql = require(ROOT + "/node_modules/mysql2/promise");
const jwt = require(ROOT + "/node_modules/jsonwebtoken");

const PORT = Number(process.env.E2E_PORT ?? 3101);
const BASE = `http://127.0.0.1:${PORT}`;
const ENDED_MESSAGE = "Skripsi ini telah diakhiri oleh Kaprodi.";
if (PORT === 3001) throw new Error("Refusing to use port 3001 (dev server).");

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    const d = detail === undefined ? "" : typeof detail === "string" ? detail : JSON.stringify(detail);
    failures.push(`${name} :: ${d}`);
    console.log(`  FAIL ${name}  ${d}`);
  }
}
const section = (t) => console.log(`\n== ${t}`);

let pool;
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0] ?? null;

async function tokenFor(userId) {
  const rows = await q(
    `SELECT DISTINCT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ? AND ur.is_active = 1 AND r.is_active = 1`,
    [userId],
  );
  const roles = rows.map((r) => r.code);
  const userType = roles.includes("STUDENT") ? "STUDENT" : roles.includes("LECTURER") || roles.includes("KAPRODI") ? "LECTURER" : roles[0] ?? null;
  return jwt.sign({ sub: String(userId), roles, userType }, process.env.JWT_SECRET, { expiresIn: "1h" });
}

async function api(method, url, token, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch (_) {}
  return { status: res.status, body: json, data: json?.data, message: json?.message };
}

const kaprodiUserOf = async (prodiId) =>
  (await one(
    `SELECT u.id FROM users u JOIN program_studi p ON p.kaprodi_staff_usr_id = u.staff_usr_id WHERE p.id = ? AND u.is_active = 1 LIMIT 1`,
    [prodiId],
  ))?.id;
const studentUserOf = async (npm) => (await one(`SELECT id FROM users WHERE npm = ? AND is_active = 1 LIMIT 1`, [npm]))?.id;
const lecturerUserOf = async (nidn) => (await one(`SELECT id FROM users WHERE nidn = ? AND is_active = 1 ORDER BY id LIMIT 1`, [nidn]))?.id;
const notifCount = async (userId, type) =>
  Number((await one(`SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND type = ?`, [userId, type])).n);

const PDF_B64 = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF").toString("base64");

async function startServer() {
  const proc = spawn(process.execPath, ["src/simsi.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), SMTP_HOST: "127.0.0.1", SMTP_PORT: "1", SMTP_SECURE: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + "/health");
      if (r.ok) return { proc, getLog: () => log };
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  proc.kill();
  throw new Error("backend did not start:\n" + log);
}

(async () => {
  pool = await mysql.createPool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    connectionLimit: 2,
  });
  const server = await startServer();
  try {
    await run();
  } catch (err) {
    fail++;
    failures.push("UNCAUGHT :: " + (err.stack || err));
    console.log("UNCAUGHT", err);
  } finally {
    server.proc.kill();
    await pool.end();
    console.log(`\n${pass} passed, ${fail} failed`);
    if (failures.length) {
      console.log("\nFailures:");
      failures.forEach((f) => console.log(" - " + f));
    }
    process.exit(fail ? 1 : 0);
  }
})();

async function run() {
  // Fixtures are picked by what the dev data looks like; abort the section (not the run) if absent.
  const outlines = await q(
    `SELECT o.id, o.npm, o.status, o.program_studi_id prodi, o.pembimbing1_nidn p1, o.pembimbing2_nidn p2,
            o.cohort_tahun_akademik tahun, o.cohort_periode_akademik periode,
            (SELECT id FROM skripsi s WHERE s.outline_id = o.id) skripsi_id
     FROM outline o`,
  );
  const byId = Object.fromEntries(outlines.map((o) => [o.id, o]));
  // Ids from the dev data of 2026-12-09 (see README for the shape each one needs).
  const A = byId[220]; // BD, ACCEPTED, disposisi APPROVED, konsultasi outline running, no SK/skripsi
  const B = byId[38]; // SI/INF prodi 7, skripsi IN_PROGRESS with Konsultasi Skripsi BAB_1
  const C = byId[37]; // prodi 7, SK COMPLETED, skripsi IN_PROGRESS
  const D = byId[219]; // prodi 7, SK SUBMITTED
  const E = byId[36]; // prodi 7, sidang SCHEDULED
  const F = byId[118]; // BD, Seminar passed + Skripsi LULUS
  const G = byId[120]; // BD, outline SUBMITTED
  for (const [n, o] of Object.entries({ A, B, C, D, E, F, G })) {
    if (!o) throw new Error(`fixture outline ${n} missing from the DB`);
  }

  const kaprodi7 = await tokenFor(await kaprodiUserOf(7));
  const kaprodi9 = await tokenFor(await kaprodiUserOf(9));
  const studentA = await tokenFor(await studentUserOf(A.npm));
  const studentAId = await studentUserOf(A.npm);
  const lecturerP2A = await lecturerUserOf(A.p2);
  const lecturerP2AToken = await tokenFor(lecturerP2A);

  // ---- fixture tweaks (restored with the DB afterwards)
  await q(`UPDATE pengajuan_disposisi_pembimbing SET status = 'SUBMITTED' WHERE outline_id = ?`, [A.id]);
  await q(
    `UPDATE konsultasi_outline_stage st JOIN kartu_konsultasi_outline k ON k.id = st.kartu_konsultasi_outline_id
     SET st.current_status = 'SUBMITTED', st.current_submission_no = 1
     WHERE k.outline_id = ? AND st.stage = 'PEMBIMBING_2'`,
    [A.id],
  );
  await q(`UPDATE skripsi SET status = 'COMPLETED' WHERE id = ?`, [B.skripsi_id]);

  // ---------------------------------------------------------------- 1. preview access
  section("1. GET /outlines/:id/akhiri access");
  let r = await api("GET", `/outlines/${A.id}/akhiri`, kaprodi9);
  check("Kaprodi of the prodi gets 200", r.status === 200, r.body);
  check("preview has allowed + reasons", r.data?.allowed === true && Array.isArray(r.data?.reasons) && r.data.reasons.includes("DIBATALKAN"), r.data);
  check("preview lists inFlight + notify", Array.isArray(r.data?.inFlight) && r.data.inFlight.length > 0 && r.data.notify?.some((n) => n.role === "MAHASISWA"), r.data);
  check("SK_KEDALUWARSA not offered without an SK", !r.data?.reasons?.includes("SK_KEDALUWARSA"), r.data?.reasons);
  r = await api("GET", `/outlines/${A.id}/akhiri`, kaprodi7);
  check("Kaprodi of another prodi gets 404", r.status === 404, r.body);
  r = await api("GET", `/outlines/${A.id}/akhiri`, studentA);
  check("student gets 404", r.status === 404, r.body);
  r = await api("GET", `/outlines/${A.id}/akhiri`, null);
  check("no token gets 401", r.status === 401, r.body);
  r = await api("GET", `/outlines/99999999/akhiri`, kaprodi9);
  check("unknown outline gets 404", r.status === 404, r.body);
  r = await api("POST", `/outlines/${A.id}/akhiri`, kaprodi7, { alasan: "DIBATALKAN", catatan: "x" });
  check("POST by another prodi's Kaprodi gets 404", r.status === 404, r.body);
  check("...and nothing was written", !(await one(`SELECT 1 x FROM pengakhiran_skripsi WHERE outline_id = ?`, [A.id])));

  // ---------------------------------------------------------------- 3. blocking rules
  section("3. Blocking rules");
  const blockCases = [
    [D, kaprodi7, "MENUNGGU_SEKRETARIAT", "SK SUBMITTED"],
    [E, kaprodi7, "SIDANG_BERJALAN", "sidang SCHEDULED"],
    [F, kaprodi9, "SUDAH_LULUS", "Skripsi LULUS"],
    [G, kaprodi9, "OUTLINE_BELUM_DITERIMA", "outline SUBMITTED"],
  ];
  for (const [o, tok, code, label] of blockCases) {
    r = await api("GET", `/outlines/${o.id}/akhiri`, tok);
    check(`preview ${label}: allowed=false, blockedBy ${code}`, r.status === 200 && r.data?.allowed === false && r.data?.blockedBy?.code === code, r.body);
    r = await api("POST", `/outlines/${o.id}/akhiri`, tok, { alasan: "DIBATALKAN", catatan: "e2e" });
    check(`POST ${label} -> 409`, r.status === 409, r.body);
    check(`...no row written (${label})`, !(await one(`SELECT 1 x FROM pengakhiran_skripsi WHERE outline_id = ?`, [o.id])));
  }
  const gagal = byId[119];
  if (gagal) {
    r = await api("GET", `/outlines/${gagal.id}/akhiri`, kaprodi9);
    check("skripsi GAGAL: blockedBy SUDAH_GAGAL", r.data?.allowed === false && r.data?.blockedBy?.code === "SUDAH_GAGAL", r.body);
  }

  // ---------------------------------------------------------------- validation
  section("Validation of POST body");
  r = await api("POST", `/outlines/${A.id}/akhiri`, kaprodi9, { alasan: "LAIN", catatan: "x" });
  check("invalid alasan -> 400", r.status === 400, r.body);
  r = await api("POST", `/outlines/${A.id}/akhiri`, kaprodi9, { alasan: "DIBATALKAN", catatan: "   " });
  check("blank catatan -> 400", r.status === 400, r.body);
  r = await api("POST", `/outlines/${A.id}/akhiri`, kaprodi9, { alasan: "DIBATALKAN", catatan: "x".repeat(2001) });
  check("catatan > 2000 -> 400", r.status === 400, r.body);
  r = await api("POST", `/outlines/${A.id}/akhiri`, kaprodi9, { alasan: "SK_KEDALUWARSA", catatan: "x" });
  check("SK_KEDALUWARSA with no SK -> 400", r.status === 400, r.body);

  // ---------------------------------------------------------------- 4. SK kedaluwarsa
  section("4. SK kedaluwarsa");
  r = await api("GET", `/outlines/${C.id}/akhiri`, kaprodi7);
  check("fresh SK: allowed, SK_KEDALUWARSA not offered", r.data?.allowed === true && !r.data.reasons.includes("SK_KEDALUWARSA"), r.body);
  check("fresh SK: berlakuSampai set", !!r.data?.sk?.berlakuSampai && r.data.sk.kedaluwarsa === false, r.data?.sk);
  r = await api("POST", `/outlines/${C.id}/akhiri`, kaprodi7, { alasan: "SK_KEDALUWARSA", catatan: "x" });
  check("SK_KEDALUWARSA on non-expired SK -> 400", r.status === 400, r.body);
  await q(`UPDATE pengajuan_sk_penelitian SET completed_at = DATE_SUB(NOW(), INTERVAL 19 MONTH) WHERE outline_id = ?`, [C.id]);
  r = await api("GET", `/outlines/${C.id}/akhiri`, kaprodi7);
  check("expired SK: reasons include SK_KEDALUWARSA", r.data?.reasons?.includes("SK_KEDALUWARSA") && r.data.sk?.kedaluwarsa === true, r.body);

  // ---------------------------------------------------------------- 5. counts (before)
  section("5. Counts before ending A (BD, pending disposisi + stage SUBMITTED)");
  const pendBefore = await api("GET", "/kaprodi/pending-actions", kaprodi9);
  const lecBefore = await api("GET", "/lecturer/pending-actions", lecturerP2AToken);
  const pipeBefore = await api("GET", "/kaprodi/dashboard/pipeline", kaprodi9);
  const inPipe = (res, npm) => (res.data?.students ?? []).some((s) => s.npm === npm);
  check("pending-actions 200", pendBefore.status === 200, pendBefore.body);
  check("A is in the Kaprodi pipeline before", inPipe(pipeBefore, A.npm), pipeBefore.status);
  check("Kaprodi pending disposisi >= 1 before", Number(pendBefore.data?.disposisi) >= 1, pendBefore.data);
  check("Pembimbing 2 has outlineConsultation pending before", Number(lecBefore.data?.outlineConsultation) >= 1, lecBefore.data);

  // ---------------------------------------------------------------- 2. end A
  section("2. End outline A (before skripsi) as DIBATALKAN");
  const notifStudentBefore = await notifCount(studentAId, "SKRIPSI_DIAKHIRI");
  const notifP2Before = await notifCount(lecturerP2A, "SKRIPSI_DIAKHIRI");
  r = await api("POST", `/outlines/${A.id}/akhiri`, kaprodi9, { alasan: "DIBATALKAN", catatan: "e2e" });
  check("POST -> 201", r.status === 201 && r.data?.alasan === "DIBATALKAN", r.body);
  r = await api("POST", `/outlines/${A.id}/akhiri`, kaprodi9, { alasan: "DIBATALKAN", catatan: "e2e" });
  check("second POST -> 409", r.status === 409, r.body);
  const row = await one(`SELECT * FROM pengakhiran_skripsi WHERE outline_id = ?`, [A.id]);
  check("pengakhiran_skripsi row exists (alasan, catatan, skripsi_id NULL)", row && row.alasan === "DIBATALKAN" && row.catatan === "e2e" && row.skripsi_id === null, row);
  check("exactly one row", Number((await one(`SELECT COUNT(*) n FROM pengakhiran_skripsi WHERE outline_id = ?`, [A.id])).n) === 1);
  check("student notified SKRIPSI_DIAKHIRI", (await notifCount(studentAId, "SKRIPSI_DIAKHIRI")) === notifStudentBefore + 1);
  check("pembimbing 2 notified SKRIPSI_DIAKHIRI", (await notifCount(lecturerP2A, "SKRIPSI_DIAKHIRI")) === notifP2Before + 1);
  r = await api("GET", `/outlines/${A.id}/akhiri`, kaprodi9);
  check("preview after: allowed=false SUDAH_DIAKHIRI + ended info", r.data?.allowed === false && r.data?.blockedBy?.code === "SUDAH_DIAKHIRI" && r.data?.ended?.catatan === "e2e", r.body);

  r = await api("POST", `/outline-consultations/me/${A.id}/submissions`, studentA, {
    fileOutline: PDF_B64,
    fileOutlineName: "outline.pdf",
  });
  check("guarded write (konsultasi outline submit) -> 409 ended message", r.status === 409 && r.message === ENDED_MESSAGE, r.body);
  const stageA = await one(
    `SELECT st.current_status FROM konsultasi_outline_stage st JOIN kartu_konsultasi_outline k ON k.id = st.kartu_konsultasi_outline_id
     WHERE k.outline_id = ? AND st.stage = 'PEMBIMBING_2'`,
    [A.id],
  );
  check("stage left untouched (SUBMITTED)", stageA?.current_status === "SUBMITTED", stageA);
  r = await api("POST", `/lecturer/outline-consultations/${(await one(`SELECT st.id FROM konsultasi_outline_stage st JOIN kartu_konsultasi_outline k ON k.id = st.kartu_konsultasi_outline_id WHERE k.outline_id = ? AND st.stage = 'PEMBIMBING_2'`, [A.id])).id}/reviews`, lecturerP2AToken, { decisionStatus: "CONTINUE", catatanKartu: "x" });
  check("guarded write (lecturer review on ended attempt) -> 409 ended message", r.status === 409 && r.message === ENDED_MESSAGE, r.body);

  // ---------------------------------------------------------------- 5. counts (after)
  section("5. Counts after ending A");
  const pendAfter = await api("GET", "/kaprodi/pending-actions", kaprodi9);
  const lecAfter = await api("GET", "/lecturer/pending-actions", lecturerP2AToken);
  const pipeAfter = await api("GET", "/kaprodi/dashboard/pipeline", kaprodi9);
  check("A left the Kaprodi pipeline", !inPipe(pipeAfter, A.npm), pipeAfter.status);
  check("Kaprodi disposisi count dropped by 1", Number(pendAfter.data?.disposisi) === Number(pendBefore.data?.disposisi) - 1, [pendBefore.data, pendAfter.data]);
  check("Kaprodi total dropped by 1", Number(pendAfter.data?.total) === Number(pendBefore.data?.total) - 1, [pendBefore.data?.total, pendAfter.data?.total]);
  check("pembimbing 2 outlineConsultation dropped by 1", Number(lecAfter.data?.outlineConsultation) === Number(lecBefore.data?.outlineConsultation) - 1, [lecBefore.data, lecAfter.data]);
  check("pembimbing 2 total dropped by 1", Number(lecAfter.data?.total) === Number(lecBefore.data?.total) - 1, [lecBefore.data?.total, lecAfter.data?.total]);
  const lecDash = await api("GET", "/lecturer/dashboard", lecturerP2AToken);
  check("lecturer dashboard has no task/student row for A", lecDash.status === 200 && !JSON.stringify(lecDash.data).includes(A.npm), lecDash.status);

  // ---------------------------------------------------------------- 6. student dashboard + restart
  section("6. Student side after being ended");
  r = await api("GET", "/student/dashboard", studentA);
  check("student dashboard 200", r.status === 200, r.body);
  check("journey.restart.kind = DIBATALKAN", r.data?.journey?.restart?.kind === "DIBATALKAN", r.data?.journey?.restart);
  check("restart carries Kaprodi note", r.data?.journey?.restart?.note === "e2e", r.data?.journey?.restart);
  check("next card is 'Mulai skripsi baru'", /Mulai skripsi baru/i.test(r.data?.next?.title ?? ""), r.data?.next?.title);
  const openSteps = (r.data?.journey?.steps ?? []).filter((st) => !st.isDone && !st.isLocked);
  check("journey locks every unfinished step of the ended attempt", openSteps.length === 0, openSteps.map((st) => st.key));
  check("journey has no active step", r.data?.journey?.activeKey === null, r.data?.journey?.activeKey);
  r = await api("GET", "/outlines/latest", studentA);
  check("GET /outlines/latest restart.kind DIBATALKAN with note", r.data?.restart?.kind === "DIBATALKAN" && r.data.restart.note === "e2e", r.data?.restart ?? r.body);

  r = await api("POST", "/outlines", studentA, {
    judul: "Rancang Bangun Sistem Informasi Penjualan Berbasis Web untuk UMKM",
    fileOutline: PDF_B64,
    fileOutlineName: "outline-baru.pdf",
  });
  check("new outline is not refused as 'outline sedang berjalan' (201)", r.status === 201, r.body);
  const newOutline = await one(`SELECT id, status FROM outline WHERE npm = ? ORDER BY id DESC LIMIT 1`, [A.npm]);
  check("new outline row created, different id", newOutline && newOutline.id !== A.id, newOutline);
  r = await api("GET", "/outlines/latest", studentA);
  check("after new outline restart is null", r.data?.restart == null, r.data?.restart);
  r = await api("POST", "/outlines", studentA, {
    judul: "Rancang Bangun Sistem Informasi Penjualan Berbasis Web untuk UMKM",
    fileOutline: PDF_B64,
    fileOutlineName: "outline-baru.pdf",
  });
  check("a second new outline is refused (409, one active)", r.status === 409, r.body);

  // ---------------------------------------------------------------- 7. guards with skripsi (B)
  section("7. Konsultasi Skripsi student (B): end, then guarded writes");
  const studentB = await tokenFor(await studentUserOf(B.npm));
  r = await api("GET", `/outlines/${B.id}/akhiri`, kaprodi7);
  check("B preview allowed", r.data?.allowed === true && r.data.skripsiId === B.skripsi_id, r.body);
  r = await api("POST", `/outlines/${B.id}/akhiri`, kaprodi7, { alasan: "DIBATALKAN", catatan: "pembimbing pindah" });
  check("B end -> 201", r.status === 201, r.body);
  const rowB = await one(`SELECT skripsi_id FROM pengakhiran_skripsi WHERE outline_id = ?`, [B.id]);
  check("pengakhiran row carries skripsi_id", Number(rowB?.skripsi_id) === B.skripsi_id, rowB);
  r = await api("POST", `/skripsi-consultations/${B.skripsi_id}/submissions`, studentB, { fileContent: PDF_B64, fileName: "bab1.pdf" });
  check("konsultasi skripsi submit -> 409 ended message", r.status === 409 && r.message === ENDED_MESSAGE, r.body);
  r = await api("POST", `/pengajuan-sidang/${B.skripsi_id}/init`, studentB, {});
  check("pengajuan sidang init -> 409", r.status === 409, r.body);
  check("...with the ended message", r.message === ENDED_MESSAGE, r.message);
  r = await api("POST", `/pengajuan-sidang-kaprodi/${B.skripsi_id}/init`, studentB, {});
  check("pengajuan sidang Kaprodi init -> 409", r.status === 409, r.body);
  check("...with the ended message", r.message === ENDED_MESSAGE, r.message);
  r = await api("POST", `/skripsi-consultations/${B.skripsi_id}/init`, studentB, {});
  check("konsultasi skripsi init -> 409 ended", r.status === 409 && r.message === ENDED_MESSAGE, r.body);
  r = await api("GET", "/outlines/latest", studentB);
  check("B restart.kind DIBATALKAN, previous skripsi listed", r.data?.restart?.kind === "DIBATALKAN", r.data?.restart ?? r.body);
  r = await api("GET", "/skripsi/me", studentB);
  check("/skripsi/me still readable for B", r.status === 200, r.status);

  // ---------------------------------------------------------------- 4/5. end C as SK_KEDALUWARSA + cohort summary
  section("4/5. End C as SK_KEDALUWARSA, cohort summary keys");
  r = await api("POST", `/outlines/${C.id}/akhiri`, kaprodi7, { alasan: "SK_KEDALUWARSA", catatan: "SK lewat 18 bulan" });
  check("C end SK_KEDALUWARSA -> 201", r.status === 201 && r.data?.alasan === "SK_KEDALUWARSA", r.body);
  const cohorts = await api("GET", "/kaprodi/dashboard/cohorts", kaprodi7);
  check("cohorts 200", cohorts.status === 200, cohorts.body);
  if (C.tahun && C.periode) {
    const pipe = await api("GET", `/kaprodi/dashboard/pipeline?tahunAkademik=${encodeURIComponent(C.tahun)}&periodeAkademik=${C.periode}`, kaprodi7);
    const sum = pipe.data?.summary ?? {};
    check("cohort summary has dibatalkan + kedaluwarsa keys", "dibatalkan" in sum && "kedaluwarsa" in sum, sum);
    check("cohort summary kedaluwarsa >= 1", Number(sum.kedaluwarsa) >= 1, sum);
    check("cohort summary dibatalkan >= 1 (B)", Number(sum.dibatalkan) >= 1, sum);
    check("C and B are out of the pipeline rows", !inPipe(pipe, C.npm) && !inPipe(pipe, B.npm), (pipe.data?.students ?? []).map((s) => s.npm));
  } else {
    check("C has cohort columns", false, C);
  }
  const recap = await api("GET", "/kaprodi/dashboard/recap", kaprodi7);
  check("recap 200", recap.status === 200, recap.body);

  // ---------------------------------------------------------------- list reads still work
  section("Lists still return ended rows");
  for (const url of ["/kaprodi/skripsi", "/kaprodi/outline-consultations", "/kaprodi/skripsi-consultations", "/kaprodi/sk-penelitian"]) {
    r = await api("GET", url, kaprodi7);
    check(`GET ${url} -> 200`, r.status === 200, r.body);
  }

  // ---------------------------------------------------------------- diakhiri_* on the lists
  section("Lists carry diakhiri_at / diakhiri_alasan");
  const rowsOf = (res) => (Array.isArray(res.data) ? res.data : res.data?.items ?? res.data?.outlines ?? []);
  const hasEnded = (rows, match, alasan) => {
    const row = rows.find(match);
    return !!row && !!row.diakhiri_at && row.diakhiri_alasan === alasan;
  };
  const hasPlain = (rows, notMatch) => rows.filter((x) => !notMatch(x)).every((x) => x.diakhiri_at === null && x.diakhiri_alasan === null);

  r = await api("GET", "/kaprodi/outline-consultations", kaprodi9);
  check("outline-consultations: A has diakhiri DIBATALKAN", r.status === 200 && hasEnded(rowsOf(r), (x) => Number(x.outline_id) === A.id, "DIBATALKAN"), r.status);
  check("outline-consultations: other rows have null fields", hasPlain(rowsOf(r), (x) => Number(x.outline_id) === A.id));
  r = await api("GET", "/kaprodi/outline-consultations?stage=PEMBIMBING_2", kaprodi9);
  check("outline-consultations?stage= excludes ended A", r.status === 200 && !rowsOf(r).some((x) => Number(x.outline_id) === A.id), r.status);
  r = await api("GET", "/kaprodi/outline-consultations?status=SUBMITTED", kaprodi9);
  check("outline-consultations?status=SUBMITTED excludes ended A", r.status === 200 && !rowsOf(r).some((x) => Number(x.outline_id) === A.id), r.status);

  r = await api("GET", "/kaprodi/skripsi-consultations", kaprodi7);
  check("skripsi-consultations: B has diakhiri DIBATALKAN", r.status === 200 && hasEnded(rowsOf(r), (x) => Number(x.skripsi_id) === B.skripsi_id, "DIBATALKAN"), r.status);
  r = await api("GET", "/kaprodi/skripsi-consultations?stage=PEMBIMBING_2", kaprodi7);
  check("skripsi-consultations?stage= excludes ended B", r.status === 200 && !rowsOf(r).some((x) => Number(x.skripsi_id) === B.skripsi_id), r.status);

  r = await api("GET", "/kaprodi/sk-penelitian", kaprodi7);
  check("kaprodi sk-penelitian: C has diakhiri SK_KEDALUWARSA", r.status === 200 && hasEnded(rowsOf(r), (x) => Number(x.outline_id) === C.id, "SK_KEDALUWARSA"), r.status);
  check("kaprodi sk-penelitian: D has null fields", hasPlain(rowsOf(r), (x) => [B.id, C.id].includes(Number(x.outline_id))) && rowsOf(r).some((x) => Number(x.outline_id) === D.id && x.diakhiri_at === null));
  const sekretariatUser = await one(
    `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles ro ON ro.id = ur.role_id
     WHERE ro.code = 'SEKRETARIAT' AND u.is_active = 1 AND ur.is_active = 1 ORDER BY u.id LIMIT 1`,
  );
  const sekretariat = sekretariatUser ? await tokenFor(sekretariatUser.id) : null;
  if (sekretariat) {
    r = await api("GET", "/sekretariat/sk-penelitian", sekretariat);
    check("sekretariat sk-penelitian: C has diakhiri SK_KEDALUWARSA", r.status === 200 && hasEnded(rowsOf(r), (x) => Number(x.outline_id) === C.id, "SK_KEDALUWARSA"), r.status);
    r = await api("GET", "/sekretariat/pengajuan-sidang", sekretariat);
    check("sekretariat pengajuan-sidang 200, rows have the fields", r.status === 200 && rowsOf(r).every((x) => "diakhiri_at" in x && "diakhiri_alasan" in x), r.status);
    r = await api("GET", "/sekretariat/disposisi-sidang", sekretariat);
    check("sekretariat disposisi-sidang 200, rows have the fields", r.status === 200 && rowsOf(r).every((x) => "diakhiri_at" in x && "diakhiri_alasan" in x), r.status);
    r = await api("GET", "/sekretariat/sk-skripsi-lanjutan", sekretariat);
    check("sekretariat sk-skripsi-lanjutan 200, rows have the fields", r.status === 200 && rowsOf(r).every((x) => "diakhiri_at" in x && "diakhiri_alasan" in x), r.status);
    r = await api("GET", "/sekretariat/skripsi", sekretariat);
    check("sekretariat skripsi: B has diakhiri DIBATALKAN", r.status === 200 && hasEnded(rowsOf(r), (x) => Number(x.id) === B.skripsi_id, "DIBATALKAN"), r.status);
  } else {
    check("a Sekretariat account exists", false);
  }

  r = await api("GET", "/kaprodi/skripsi", kaprodi7);
  check("kaprodi skripsi: B DIBATALKAN, C SK_KEDALUWARSA", r.status === 200 && hasEnded(rowsOf(r), (x) => Number(x.id) === B.skripsi_id, "DIBATALKAN") && hasEnded(rowsOf(r), (x) => Number(x.id) === C.skripsi_id, "SK_KEDALUWARSA"), r.status);
  r = await api("GET", "/kaprodi/pengajuan-sidang-kaprodi", kaprodi7);
  check("kaprodi pengajuan-sidang-kaprodi 200, rows have the fields", r.status === 200 && rowsOf(r).every((x) => "diakhiri_at" in x && "diakhiri_alasan" in x), r.body?.message);
  r = await api("GET", "/kaprodi/pengajuan-sidang-kaprodi?status=SUBMITTED", kaprodi7);
  check("kaprodi pengajuan-sidang-kaprodi?status=SUBMITTED 200 and no ended rows", r.status === 200 && rowsOf(r).every((x) => x.diakhiri_at === null), r.body?.message);
  r = await api("GET", "/kaprodi/sk-skripsi-lanjutan", kaprodi7);
  check("kaprodi sk-skripsi-lanjutan 200, rows have the fields", r.status === 200 && rowsOf(r).every((x) => "diakhiri_at" in x && "diakhiri_alasan" in x), r.status);

  r = await api("GET", "/outlines", kaprodi7);
  const outlineRows = r.data?.outlines ?? [];
  check("GET /outlines: B (latest outline of its student) has diakhiri DIBATALKAN", r.status === 200 && hasEnded(outlineRows, (x) => Number(x.id) === B.id, "DIBATALKAN"), r.body?.message ?? outlineRows.length);
  r = await api("GET", "/pengajuan-disposisi-pembimbing", kaprodi9);
  check("kaprodi disposisi list 200, rows have the fields", r.status === 200 && rowsOf(r).every((x) => "diakhiri_at" in x && "diakhiri_alasan" in x), r.body?.message);

  const lecB1 = await tokenFor(await lecturerUserOf(B.p1));
  r = await api("GET", "/lecturer/skripsi", lecB1);
  check("lecturer skripsi: B DIBATALKAN", r.status === 200 && hasEnded(rowsOf(r), (x) => Number(x.id) === B.skripsi_id, "DIBATALKAN"), r.status);

  section("Revisi list and summary");
  const revisi = await api("GET", "/kaprodi/revisi-pasca-sidang", kaprodi7);
  check("kaprodi revisi 200, rows have the fields", revisi.status === 200 && rowsOf(revisi).every((x) => "diakhiri_at" in x && "diakhiri_alasan" in x), revisi.body?.message);
  const sm = revisi.body?.summary ?? {};
  check("revisi summary keeps its keys", ["total", "menungguTtd", "menungguMahasiswa", "selesai"].every((k) => typeof sm[k] === "number"), sm);
  const live = rowsOf(revisi).filter((x) => !x.diakhiri_at && Number(x.is_completed) === 0);
  const waitingTtd = live.filter((x) => x.activeStage?.currentStatus === "SUBMITTED").length;
  const waitingStudent = live.filter((x) => ["WAITING_SUBMISSION", "NEED_REVISION"].includes(x.activeStage?.currentStatus)).length;
  check("summary.menungguTtd matches the non-ended rows", sm.menungguTtd === waitingTtd, [sm.menungguTtd, waitingTtd]);
  check("summary.menungguMahasiswa matches the non-ended rows", sm.menungguMahasiswa === waitingStudent, [sm.menungguMahasiswa, waitingStudent]);
  for (const st of ["MENUNGGU_TTD", "MENUNGGU_MAHASISWA", "PERLU_REVISI", "SELESAI"]) {
    r = await api("GET", `/kaprodi/revisi-pasca-sidang?status=${st}`, kaprodi7);
    check(`kaprodi revisi ?status=${st} -> 200`, r.status === 200, r.body?.message);
  }
  const lecRevisi = await api("GET", "/lecturer/revisi-pasca-sidang", lecB1);
  check("lecturer revisi 200, rows have the fields", lecRevisi.status === 200 && rowsOf(lecRevisi).every((x) => "diakhiri_at" in x && "diakhiri_alasan" in x), lecRevisi.body?.message);
}
