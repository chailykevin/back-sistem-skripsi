// E2E test for the outline -> disposisi -> konsultasi outline -> SK Penulisan flow, for a Skripsi
// student (INF) and a Seminar Bisnis Digital student (BD). Writes to the dev DB (SQL fixtures + real
// API writes): run backup first, restore after. See README.md.
//   node scripts/e2e/outline-sk.e2e.js
// E2E_PDF_DIR=<folder> also saves every PDF the run generated there, to look at them by eye.
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const ROOT = path.resolve(__dirname, "../..");
require(ROOT + "/node_modules/dotenv").config({ path: ROOT + "/.env", quiet: true });
const mysql = require(ROOT + "/node_modules/mysql2/promise");
const jwt = require(ROOT + "/node_modules/jsonwebtoken");
const { hasSignature, signatureExistsSql, signatureReader } = require(ROOT + "/src/utils/signature");
const { collectDocumentProblems, earlyWarnings } = require(ROOT + "/src/utils/documentChecks");
const { formulirEarlyWarnings, loadFormulirInputs } = require(ROOT + "/src/services/disposisiFormulir.service");
const { loadHalamanChecks } = require(ROOT + "/src/services/skPenulisan.service");
const { getDataReadiness } = require(ROOT + "/src/services/dataReadiness.service");

const PORT = Number(process.env.E2E_PORT ?? 3101);
const BASE = `http://127.0.0.1:${PORT}`;
if (PORT === 3001) throw new Error("Refusing to use port 3001 (dev server).");

const GENERIC_500 = "Terjadi kesalahan pada server. Silakan coba lagi atau hubungi admin.";
const PDF_B64 = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF").toString("base64");
// A real signature-sized PNG (the 1x1 one is refused by the signature normaliser): transparent, black diagonal strokes.
function makePng(w = 160, h = 60) {
  const zlib = require("zlib");
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const on = Math.abs(x - y * 2) < 4 || Math.abs(x - (w - y * 2)) < 4;
      const o = y * (w * 4 + 1) + 1 + x * 4;
      if (on) {
        raw[o] = 0;
        raw[o + 1] = 0;
        raw[o + 2] = 0;
        raw[o + 3] = 255;
      }
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}
const PNG_B64 = makePng();
const PNG_DATA_URL = "data:image/png;base64," + PNG_B64;
const XLSX_B64 = Buffer.from("PK\u0003\u0004fake-xlsx").toString("base64");
const PERIOD_ID = 8; // the SK window row that is moved around (original values are put back at the end)

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    const d = detail === undefined ? "" : typeof detail === "string" ? detail : JSON.stringify(detail);
    failures.push(`${name} :: ${d}`);
    console.log(`  FAIL ${name}  ${d}`);
  }
}
const section = (t) => console.log(`\n== ${t}`);

let pool;
let serverLog = () => "";
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0] ?? null;
const count = async (sql, params) => Number((await one(sql, params)).n);

const allMessages = []; // every message returned, with the request that produced it
const serverErrors = []; // 500s with the stderr emitted during the request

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
  const logStart = serverLog().length;
  const t0 = Date.now();
  const res = await fetch(BASE + url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch (_) {}
  const out = { status: res.status, body: json, data: json?.data, message: json?.message, ms: Date.now() - t0 };
  if (out.message) allMessages.push({ req: `${method} ${url}`, status: out.status, message: out.message });
  if (out.status === 500) {
    await new Promise((r) => setTimeout(r, 100));
    serverErrors.push({ req: `${method} ${url}`, message: out.message, errorCode: json?.errorCode, stderr: serverLog().slice(logStart).trim().slice(0, 1500) });
  }
  return out;
}

// expect(name, res, status, messageRegexOrString?)
function expectRes(name, res, status, msg) {
  let ok = res.status === status;
  if (ok && msg) ok = msg instanceof RegExp ? msg.test(res.message ?? "") : (res.message ?? "").includes(msg);
  check(name, ok, { status: res.status, expectedStatus: status, message: res.message });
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
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + "/health");
      if (r.ok) return proc;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  proc.kill();
  throw new Error("backend did not start:\n" + log);
}

let originalPeriod = null;
const openPeriod = () =>
  q(`UPDATE outline_submission_period SET open_at = DATE_SUB(NOW(), INTERVAL 1 DAY), close_at = DATE_ADD(NOW(), INTERVAL 30 DAY) WHERE id = ?`, [PERIOD_ID]);
const closePeriod = () =>
  q(`UPDATE outline_submission_period SET open_at = DATE_SUB(NOW(), INTERVAL 3 DAY), close_at = DATE_SUB(NOW(), INTERVAL 2 DAY) WHERE id = ?`, [PERIOD_ID]);

(async () => {
  pool = await mysql.createPool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    connectionLimit: 3,
    dateStrings: true,
  });
  let proc;
  try {
    originalPeriod = await one(`SELECT open_at, close_at FROM outline_submission_period WHERE id = ?`, [PERIOD_ID]);
    proc = await startServer();
    await run();
  } catch (err) {
    fail++;
    failures.push("UNCAUGHT :: " + (err.stack || err));
    console.log("UNCAUGHT", err);
  } finally {
    try {
      if (originalPeriod) {
        await q(`UPDATE outline_submission_period SET open_at = ?, close_at = ? WHERE id = ?`, [originalPeriod.open_at, originalPeriod.close_at, PERIOD_ID]);
      }
    } catch (_) {}
    if (proc) proc.kill();
    await pool.end();
    report();
    process.exit(fail ? 1 : 0);
  }
})();

function report() {
  section("English-looking messages");
  const englishRe = /not found|\bOnly |\bInvalid|\brequired|Forbidden|Unauthorized|\bStage |Review saved|\bfailed|\bmust be|\bcannot\b|\balready\b|\bsuccess|\berror\b/;
  const english = allMessages.filter((m) => englishRe.test(m.message));
  const uniq = [...new Map(english.map((m) => [m.message, m])).values()];
  if (!uniq.length) console.log("  none among", allMessages.length, "messages");
  uniq.forEach((m) => console.log(`  ENGLISH? [${m.status}] ${m.req} -> "${m.message}"`));
  check("no English-looking message in the run", uniq.length === 0, uniq.map((m) => `${m.req} "${m.message}"`));

  section("500 responses");
  if (!serverErrors.length) console.log("  none");
  serverErrors.forEach((e) => {
    console.log(`  500 ${e.req} body=${JSON.stringify(e.message)}\n    stderr: ${e.stderr.replace(/\n/g, "\n    ")}`);
  });
  check("no 500 in the run", serverErrors.length === 0, serverErrors.map((e) => e.req));
  check(
    "every 500 body is the generic Indonesian message with its reference code",
    serverErrors.every(
      (e) => /^[A-Z2-9]{6}$/.test(e.errorCode || "") && e.message === `${GENERIC_500} (Kode: ${e.errorCode})`,
    ),
  );

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log("\nFailures:");
    failures.forEach((f) => console.log(" - " + f));
  }
}

async function savePdfs(students, dir) {
  section("saved PDFs");
  for (const S of students) {
    const target = path.join(dir, S.label.replace("/", " - "));
    fs.mkdirSync(target, { recursive: true });
    const rows = await q(
      `SELECT 1 urutan, file_name, file_content FROM pengajuan_disposisi_pembimbing_file
       WHERE pengajuan_disposisi_pembimbing_id = ? AND file_type = 'PENGAJUAN_DISPOSISI_PEMBIMBING'
       UNION ALL SELECT 2, file_name, file_content FROM kartu_konsultasi_outline WHERE outline_id = ?
       UNION ALL SELECT 3, file_name, file_content FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND file_type = 'HALAMAN_PERSETUJUAN'
       UNION ALL SELECT 4, file_name, file_content FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND source = 'GENERATED'`,
      [S.disp.id, S.outlineId, S.sk.id, S.sk.id],
    );
    rows.forEach((row, i) => {
      const file = path.join(target, `${i + 1}. ${row.file_name}`);
      fs.writeFileSync(file, Buffer.from(row.file_content, "base64"));
      console.log("  " + file);
    });
  }
}

async function createStudent({ npm, nama, prodiId, tahap, sks }) {
  await q(
    `INSERT INTO mahasiswa (npm, nama, sks, program_studi_id, tahap_tugas_akhir) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE nama = VALUES(nama), sks = VALUES(sks), program_studi_id = VALUES(program_studi_id), tahap_tugas_akhir = VALUES(tahap_tugas_akhir)`,
    [npm, nama, sks, prodiId, tahap],
  );
  await q(
    `INSERT INTO users (username, npm, is_active, signature_image) VALUES (?, ?, 1, ?)
     ON DUPLICATE KEY UPDATE npm = VALUES(npm), is_active = 1, signature_image = VALUES(signature_image)`,
    [npm, npm, PNG_DATA_URL],
  );
  const u = await one(`SELECT id FROM users WHERE username = ?`, [npm]);
  const role = await one(`SELECT id FROM roles WHERE code = 'STUDENT'`);
  const has = await count(`SELECT COUNT(*) n FROM user_roles WHERE user_id = ? AND role_id = ?`, [u.id, role.id]);
  if (!has) {
    await q(`INSERT INTO user_roles (user_id, role_id, program_studi_id, is_active) VALUES (?, ?, ?, 1)`, [u.id, role.id, prodiId]);
  }
  return u.id;
}

const DISPOSISI_INF_NPMS = ["E2E0003", "E2E0004", "E2E0005", "E2E0006", "E2E0007", "E2E0008"];
const DISPOSISI_BD_NPM = "E2E0009";

// Regression for the disposisi fixes: concurrent creates (no deadlock), a returned disposisi whose
// proposed dosen is no longer eligible, a Seminar student who became a Skripsi student, and the
// list summaries.
async function disposisiRegression({ kaprodiInf, kaprodiBd, P1, P2 }) {
  section("disposisi: concurrent creates, ineligible dosen on resubmit, list summary");
  const kInfToken = await tokenFor(kaprodiInf);
  const kBdToken = await tokenFor(kaprodiBd);
  const students = [];
  for (const npm of DISPOSISI_INF_NPMS) {
    const uid = await createStudent({ npm, nama: `E2E Disposisi ${npm}`, prodiId: 7, tahap: "SKRIPSI", sks: 143 });
    students.push({ npm, uid, token: await tokenFor(uid) });
  }
  const bdUid = await createStudent({ npm: DISPOSISI_BD_NPM, nama: "E2E Disposisi Seminar", prodiId: 9, tahap: "SEMINAR_BISNIS_DIGITAL", sks: 130 });
  const bd = { npm: DISPOSISI_BD_NPM, uid: bdUid, token: await tokenFor(bdUid) };

  const acceptOutline = async (S, kToken) => {
    const created = await api("POST", "/outlines", S.token, { judul: `Judul E2E ${S.npm}`, fileOutline: PDF_B64, fileOutlineName: "x.pdf" });
    S.outlineId = (await one(`SELECT id FROM outline WHERE npm = ? ORDER BY id DESC LIMIT 1`, [S.npm]))?.id;
    const accepted = await api("PATCH", `/outlines/${S.outlineId}/review`, kToken, { status: "ACCEPTED" });
    check(`${S.npm}: outline created and accepted`, created.status === 201 && accepted.status === 200, { created: created.status, accepted: accepted.status });
  };
  for (const S of students) await acceptOutline(S, kInfToken);
  await acceptOutline(bd, kBdToken);

  const npmList = students.map((s) => s.npm);
  const disposisiBase = (S) => ({ outlineId: S.outlineId, noHp: "081234567890", pembimbing1DiajukanNidn: P1, pembimbing2DiajukanNidn: P2, perluSuratPengantar: false, fileTranskrip: PDF_B64, fileTranskripName: "transkrip.pdf" });
  const clearDisposisi = async () => {
    const ids = (await q(`SELECT id FROM pengajuan_disposisi_pembimbing WHERE npm IN (?)`, [npmList])).map((r) => r.id);
    if (!ids.length) return;
    await q(`DELETE FROM pengajuan_disposisi_pembimbing_file WHERE pengajuan_disposisi_pembimbing_id IN (?)`, [ids]);
    await q(`DELETE FROM pengajuan_disposisi_pembimbing WHERE id IN (?)`, [ids]);
  };

  for (let round = 1; round <= 3; round++) {
    const res = await Promise.all(students.map((S) => api("POST", "/pengajuan-disposisi-pembimbing", S.token, disposisiBase(S))));
    check(`round ${round}: six simultaneous disposisi creates all 201`, res.every((r) => r.status === 201), res.map((r) => [r.status, r.message]));
    const rows = await q(`SELECT id FROM pengajuan_disposisi_pembimbing WHERE npm IN (?)`, [npmList]);
    check(`round ${round}: six disposisi rows`, rows.length === 6, rows.length);
    const perRow = await Promise.all(rows.map((r) => count(`SELECT COUNT(*) n FROM pengajuan_disposisi_pembimbing_file WHERE pengajuan_disposisi_pembimbing_id = ? AND file_type = 'TRANSKRIP'`, [r.id])));
    check(`round ${round}: each has exactly one TRANSKRIP file`, perRow.every((n) => n === 1), perRow);
    if (round < 3) await clearDisposisi();
  }

  // Pembimbing 1 stops being eligible for INF while the disposisi waits for a revision.
  const S = students[0];
  const disp = await one(`SELECT id FROM pengajuan_disposisi_pembimbing WHERE npm = ?`, [S.npm]);
  const resubmit = (id, token, body) => api("PATCH", `/pengajuan-disposisi-pembimbing/${id}/resubmit`, token, body);
  const returned = await api("PATCH", `/pengajuan-disposisi-pembimbing/${disp.id}/review`, kInfToken, { status: "NEED_REVISION", syaratTranskrip: true, catatanKaprodi: "Pilih pembimbing lain" });
  expectRes("Kaprodi returns the disposisi -> 200", returned, 200);
  const eligibleRow = await one(`SELECT * FROM dosen_bimbing_prodi WHERE dosen_nidn = ? AND program_studi_id = 7`, [P1]);
  const other = await one(`SELECT dosen_nidn FROM dosen_bimbing_prodi WHERE program_studi_id = 7 AND dosen_nidn NOT IN (?, ?) LIMIT 1`, [P1, P2]);
  check("fixture: Pembimbing 1 has an INF row and a third INF dosen exists", !!eligibleRow && !!other, { eligibleRow, other });
  if (eligibleRow && other) {
    try {
      await q(`DELETE FROM dosen_bimbing_prodi WHERE id_dosen_bimbing_prodi = ?`, [eligibleRow.id_dosen_bimbing_prodi]);
      expectRes("resubmit with the no longer eligible pembimbing -> 400", await resubmit(disp.id, S.token, { pembimbing1DiajukanNidn: P1, pembimbing2DiajukanNidn: P2 }), 400, "tidak tersedia");
      expectRes("resubmit with another eligible dosen -> 200", await resubmit(disp.id, S.token, { pembimbing1DiajukanNidn: other.dosen_nidn, pembimbing2DiajukanNidn: P2 }), 200);
      check("disposisi SUBMITTED again", (await one(`SELECT status FROM pengajuan_disposisi_pembimbing WHERE id = ?`, [disp.id])).status === "SUBMITTED");
    } finally {
      const cols = Object.keys(eligibleRow);
      await q(`INSERT IGNORE INTO dosen_bimbing_prodi (${cols.join(", ")}) VALUES (?)`, [cols.map((c) => eligibleRow[c])]);
    }
  }

  // A Seminar student whose KRS became Skripsi has no proposed pembimbing to fall back on.
  const seminarBase = { outlineId: bd.outlineId, noHp: "081234567800", perluSuratPengantar: false, fileTranskrip: PNG_B64, fileTranskripName: "dpa.png", fileKtm: PNG_B64, fileKtmName: "ktm.png" };
  expectRes("Seminar disposisi create -> 201", await api("POST", "/pengajuan-disposisi-pembimbing", bd.token, seminarBase), 201);
  const bdDisp = await one(`SELECT id FROM pengajuan_disposisi_pembimbing WHERE npm = ?`, [bd.npm]);
  expectRes("Kaprodi BD returns the Seminar disposisi -> 200", await api("PATCH", `/pengajuan-disposisi-pembimbing/${bdDisp.id}/review`, kBdToken, { status: "NEED_REVISION", syaratTranskrip: true, catatanKaprodi: "Perbaiki" }), 200);
  await q(`UPDATE mahasiswa SET tahap_tugas_akhir = 'SKRIPSI' WHERE npm = ?`, [bd.npm]);
  expectRes("resubmit without pembimbing after the tahap became SKRIPSI -> 400", await resubmit(bdDisp.id, bd.token, { noHp: "081234567801" }), 400, "wajib diisi");
  expectRes("resubmit with two eligible dosen -> 200", await resubmit(bdDisp.id, bd.token, { pembimbing1DiajukanNidn: P1, pembimbing2DiajukanNidn: P2, fileTranskrip: PDF_B64, fileTranskripName: "transkrip.pdf" }), 200);

  // List summaries: same filters, not the status filter and not the page.
  const prodiIds = (await q(`SELECT p.id FROM program_studi p JOIN users u ON u.staff_usr_id = p.kaprodi_staff_usr_id WHERE u.id = ?`, [kaprodiInf])).map((r) => r.id);
  const latest = `INNER JOIN (SELECT npm, MAX(id) AS max_id FROM outline GROUP BY npm) latest ON latest.npm = o.npm AND latest.max_id = o.id`;
  const wantOutline = await one(
    `SELECT COUNT(*) total, COALESCE(SUM(o.status = 'SUBMITTED'), 0) menunggu, COALESCE(SUM(o.status = 'ACCEPTED'), 0) selesai
     FROM outline o INNER JOIN mahasiswa m ON m.npm = o.npm ${latest} WHERE m.program_studi_id IN (?)`,
    [prodiIds],
  );
  const wantDisposisi = await one(
    `SELECT COUNT(*) total,
            COALESCE(SUM(pj.status = 'SUBMITTED' AND NOT EXISTS (SELECT 1 FROM pengakhiran_skripsi pk WHERE pk.outline_id = o.id)), 0) menunggu,
            COALESCE(SUM(pj.status = 'APPROVED'), 0) selesai
     FROM pengajuan_disposisi_pembimbing pj INNER JOIN outline o ON o.id = pj.outline_id INNER JOIN mahasiswa m ON m.npm = pj.npm
     WHERE m.program_studi_id IN (?)`,
    [prodiIds],
  );
  const asSummary = (w) => ({ total: Number(w.total), menungguKaprodi: Number(w.menunggu), selesai: Number(w.selesai) });
  for (const [name, url, want] of [
    ["outlines", "/outlines", asSummary(wantOutline)],
    ["disposisi", "/pengajuan-disposisi-pembimbing", asSummary(wantDisposisi)],
  ]) {
    const paged = await api("GET", `${url}?page=1&limit=2`, kInfToken);
    check(`${name}: summary equals the direct counts`, paged.status === 200 && JSON.stringify(paged.body?.summary) === JSON.stringify(want), { got: paged.body?.summary, want });
    check(`${name}: summary numbers are JS numbers`, Object.values(paged.body?.summary ?? {}).every((v) => typeof v === "number"));
    const filtered = await api("GET", `${url}?page=1&limit=2&status=NEED_REVISION`, kInfToken);
    check(`${name}: summary unchanged with the status filter`, JSON.stringify(filtered.body?.summary) === JSON.stringify(want), { got: filtered.body?.summary, want });
  }
}

async function run() {
  // ---------- fixtures ----------
  section("fixtures");
  const kaprodiOf = async (prodiId) =>
    (await one(
      `SELECT u.id FROM users u JOIN program_studi p ON p.kaprodi_staff_usr_id = u.staff_usr_id
       JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = 'KAPRODI'
       WHERE p.id = ? AND u.is_active = 1 LIMIT 1`,
      [prodiId],
    ))?.id;
  const sekretariatId = (
    await one(
      `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = 'SEKRETARIAT'
       WHERE u.is_active = 1 ORDER BY u.id LIMIT 1`,
    )
  )?.id;
  const kaprodiInf = await kaprodiOf(7);
  const kaprodiBd = await kaprodiOf(9);
  check("fixture: Kaprodi INF, Kaprodi BD and a Sekretariat user exist", kaprodiInf && kaprodiBd && sekretariatId, { kaprodiInf, kaprodiBd, sekretariatId });

  const cand = await q(
    `SELECT b.dosen_nidn nidn, (SELECT dsnTtd FROM widya_miko.m_dosen m WHERE m.dsnId = b.dosen_nidn LIMIT 1) ttd,
            (SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = 'PEMBIMBING'
             WHERE u.nidn = b.dosen_nidn AND u.is_active = 1 ORDER BY u.id LIMIT 1) uid
     FROM dosen_bimbing_prodi b WHERE b.program_studi_id = 9
       AND b.dosen_nidn IN (SELECT dosen_nidn FROM dosen_bimbing_prodi WHERE program_studi_id = 7)`,
  );
  const usable = cand.filter((c) => c.uid && hasSignature(c.ttd));
  check("fixture: two pembimbing eligible for INF and BD with SIMIKO signature and active account", usable.length >= 2, cand.map((c) => [c.nidn, !!c.uid, hasSignature(c.ttd)]));
  if (usable.length < 2 || !kaprodiInf || !kaprodiBd || !sekretariatId) throw new Error("fixtures missing");
  const [d1, d2] = usable;
  const P1 = d1.nidn;
  const P2 = d2.nidn;
  const lec1 = d1.uid; // Pembimbing 1
  const lec2 = d2.uid; // Pembimbing 2

  const A = { key: "A", label: "INF/Skripsi", npm: "E2E0001", prodi: 7, kaprodi: kaprodiInf, jenisSk: "SKRIPSI", kode: "Skep-Skripsi", seminar: false, judul: "Perancangan Sistem Informasi Administrasi Skripsi Berbasis Web dengan Metode Agile pada Fakultas Teknologi Informasi Universitas Widya Dharma Pontianak" };
  const B = { key: "B", label: "BD/Seminar", npm: "E2E0002", prodi: 9, kaprodi: kaprodiBd, jenisSk: "SEMINAR_BISNIS_DIGITAL", kode: "Skep-BD701", seminar: true, judul: "Analisis Strategi Pemasaran Digital melalui Media Sosial terhadap Keputusan Pembelian Konsumen pada UMKM Kuliner di Kota Pontianak" };
  A.uid = await createStudent({ npm: A.npm, nama: "E2E Mahasiswa Skripsi", prodiId: 7, tahap: "SKRIPSI", sks: 143 });
  B.uid = await createStudent({ npm: B.npm, nama: "E2E Mahasiswa Seminar", prodiId: 9, tahap: "SEMINAR_BISNIS_DIGITAL", sks: 130 });
  for (const npm of [...DISPOSISI_INF_NPMS, DISPOSISI_BD_NPM]) {
    const stale = await count(`SELECT COUNT(*) n FROM outline WHERE npm = ?`, [npm]);
    if (stale) throw new Error(`${npm} already has outlines: restore the backup before re-running`);
  }
  for (const S of [A, B]) {
    const stale = await count(`SELECT COUNT(*) n FROM outline WHERE npm = ?`, [S.npm]);
    if (stale) throw new Error(`${S.npm} already has outlines: restore the backup before re-running`);
    S.token = await tokenFor(S.uid);
    S.kToken = await tokenFor(S.kaprodi);
  }
  const sekToken = await tokenFor(sekretariatId);
  const t1 = await tokenFor(lec1);
  const t2 = await tokenFor(lec2);
  // Pembimbing 1 / 2 as assigned by Kaprodi: P1 = lec1, P2 = lec2.
  check("fixture: pembimbing tokens carry LECTURER", (jwt.decode(t1).roles || []).includes("LECTURER") && (jwt.decode(t2).roles || []).includes("LECTURER"));
  check("fixture: students have a saved signature", hasSignature((await one(`SELECT signature_image s FROM users WHERE id = ?`, [A.uid])).s));

  // ---------- early warnings ----------
  // A staff account SIMIKO doesn't know, so it has no signature (widya_miko itself is never written).
  const NO_SIG_STAFF = "e2e-tanpa-ttd";
  await q(`INSERT IGNORE INTO staf (usr_id, nama, username) VALUES (?, 'E2E Staf Tanpa TTD', 'e2e-tanpa-ttd')`, [NO_SIG_STAFF]);
  const dosenSigs = await q(
    `SELECT d.nidn, d.nama, m.dsnTtd ttd, ${signatureExistsSql("m.dsnTtd")} adaSql FROM dosen d JOIN widya_miko.m_dosen m ON m.dsnId = d.nidn`,
  );
  check("the SQL signature check agrees with hasSignature for every dosen", dosenSigs.length > 0 && dosenSigs.every((d) => Boolean(d.adaSql) === hasSignature(d.ttd)));
  const noSigDosen = dosenSigs.find((d) => !hasSignature(d.ttd));
  check("fixture: a dosen without a SIMIKO signature", !!noSigDosen);

  // Sets one column for a while. Returns the undo.
  const setCol = async (table, col, id, value) => {
    const before = (await one(`SELECT ${col} v FROM ${table} WHERE id = ?`, [id])).v;
    await q(`UPDATE ${table} SET ${col} = ? WHERE id = ?`, [value, id]);
    return () => q(`UPDATE ${table} SET ${col} = ? WHERE id = ?`, [before, id]);
  };
  const problem = {
    mahasiswaTtd: (S) => () => setCol("users", "signature_image", S.uid, null),
    mahasiswaTidakAktif: (S) => () => setCol("users", "is_active", S.uid, 0),
    kaprodiTtd: (S) => () => setCol("program_studi", "kaprodi_staff_usr_id", S.prodi, NO_SIG_STAFF),
    // The Kaprodi still has to reach the page, so their account moves to the staff row as well.
    kaprodiTtdDenganAkun: (S) => async () => {
      const a = await setCol("program_studi", "kaprodi_staff_usr_id", S.prodi, NO_SIG_STAFF);
      const b = await setCol("users", "staff_usr_id", S.kaprodi, NO_SIG_STAFF);
      return async () => {
        await a();
        await b();
      };
    },
  };
  const warningsOf = (res) => ({ status: res.status, sig: res.data?.missingSignatures, fields: res.data?.missingFields });
  const isEmpty = (w) => w.status === 200 && Array.isArray(w.sig) && w.sig.length === 0 && Array.isArray(w.fields) && w.fields.length === 0;
  const sigList = (w) => (w.sig ?? []).map((s) => `${s.role}:${s.kind}`).sort().join(",");
  const fieldList = (w) => (w.fields ?? []).map((f) => `${f.label}:${f.fixBy}`).sort().join(",");

  // Break one thing, see exactly that warning on every page in `reads`, see the real step (`act`) refuse
  // for the same reason with nothing written, put it back, see the warning gone.
  async function warnsThenBlocks(name, { breakIt, reads, sig = "", fields = "", act, status = 400, message, untouched, adminCheck }) {
    const undo = await breakIt();
    try {
      // Setup data must also show on the Admin "Cek kelengkapan data" page.
      if (adminCheck) {
        const { fakultas } = await getDataReadiness();
        const scopes = fakultas.flatMap((f) => [{ key: `fakultas ${f.id}`, problems: f.problems }, ...f.prodi.map((p) => ({ key: `prodi ${p.id}`, problems: p.problems }))]);
        const found = scopes.find((x) => x.key === adminCheck.scope)?.problems.map((x) => x.code) ?? [];
        check(`${name}: reported on the Admin data check`, found.includes(adminCheck.code), found);
      }
      for (const [who, read] of reads) {
        const res = await read();
        const w = warningsOf(res);
        check(`${name}: warning on the ${who} page`, w.status === 200 && sigList(w) === sig && fieldList(w) === fields, w);
        const text = JSON.stringify(res.body ?? {});
        check(`${name}: no signature content in the ${who} response`, !/data:image|iVBORw0KGgo|signature_image|dsnTtd/.test(text));
      }
      if (act) {
        const before = JSON.stringify(await untouched());
        expectRes(`${name}: the real step blocks for the same reason`, await act(), status, message);
        check(`${name}: nothing written by the blocked step`, JSON.stringify(await untouched()) === before);
      }
    } finally {
      await undo();
    }
    for (const [who, read] of reads) {
      const w = warningsOf(await read());
      check(`${name}: warning gone from the ${who} page once restored`, isEmpty(w), w);
    }
  }
  // Same breakage, but the step is finished or the attempt was ended: the page stays quiet.
  async function staysQuiet(name, breakIt, reads) {
    const undo = await breakIt();
    try {
      for (const [who, read] of reads) {
        const w = warningsOf(await read());
        check(`${name}: no warning on the ${who} page`, isEmpty(w), w);
      }
    } finally {
      await undo();
    }
  }
  const ended = (S, breakIt) => async () => {
    const undo = await breakIt();
    await q(`INSERT INTO pengakhiran_skripsi (outline_id, alasan, catatan) VALUES (?, 'DIBATALKAN', 'e2e')`, [S.outlineId]);
    return async () => {
      await q(`DELETE FROM pengakhiran_skripsi WHERE outline_id = ?`, [S.outlineId]);
      await undo();
    };
  };
  // The dev data has no Kaprodi whose name two dosen share, so SIMIKO's answer is faked here.
  const fakeDuplicateNames = {
    query: (sql, params) =>
      /c_useradm/.test(sql) ? Promise.resolve([[{ usrNama: "E2E Kaprodi" }, { usrNama: "E2E Kaprodi" }]]) : pool.query(sql, params),
  };

  async function disposisiWarnings(S, approve) {
    const detail = `/pengajuan-disposisi-pembimbing/${S.disp.id}`;
    const reads = [["Kaprodi disposisi", () => api("GET", detail, S.kToken)]];
    const act = () => api("PATCH", `${detail}/review`, S.kToken, approve);
    const untouched = async () => [
      (await one(`SELECT status FROM pengajuan_disposisi_pembimbing WHERE id = ?`, [S.disp.id])).status,
      await count(`SELECT COUNT(*) n FROM pengajuan_disposisi_pembimbing_file WHERE pengajuan_disposisi_pembimbing_id = ? AND file_type = 'PENGAJUAN_DISPOSISI_PEMBIMBING'`, [S.disp.id]),
      await count(`SELECT COUNT(*) n FROM kartu_konsultasi_outline WHERE outline_id = ?`, [S.outlineId]),
    ];
    const base = { reads, act, untouched };
    const p = `${S.key} disposisi`;
    const clean = warningsOf(await reads[0][1]());
    check(`${p}: complete data, pembimbing not chosen yet -> no warning`, isEmpty(clean), clean);
    const own = await api("GET", detail, S.token);
    check(`${p}: the student's own read carries no warnings`, own.status === 200 && own.data.missingSignatures === undefined, own.status);

    await warnsThenBlocks(`${p}, student signature`, { ...base, breakIt: problem.mahasiswaTtd(S), sig: "Mahasiswa:MAHASISWA", message: /tanda tangan.*Mahasiswa/ });
    await warnsThenBlocks(`${p}, Kaprodi signature`, { ...base, breakIt: problem.kaprodiTtdDenganAkun(S), adminCheck: { scope: `prodi ${S.prodi}`, code: "NAMA_TIDAK_COCOK" }, sig: "Kaprodi:KAPRODI", message: /tanda tangan.*Kaprodi \(E2E Staf Tanpa TTD\)/ });
    await warnsThenBlocks(`${p}, inactive student`, { ...base, breakIt: problem.mahasiswaTidakAktif(S), sig: "Mahasiswa:MAHASISWA_TIDAK_AKTIF", status: 409, message: /tidak aktif/ });
    await warnsThenBlocks(`${p}, empty No HP`, { ...base, breakIt: () => setCol("pengajuan_disposisi_pembimbing", "no_hp", S.disp.id, null), fields: "No HP:MAHASISWA", message: /data berikut kosong: No HP\./ });
    if (S.seminar) {
      await staysQuiet(`${p}, SKS not printed on the Seminar form`, async () => {
        const before = (await one(`SELECT sks v FROM mahasiswa WHERE npm = ?`, [S.npm])).v;
        await q(`UPDATE mahasiswa SET sks = 0 WHERE npm = ?`, [S.npm]);
        return () => q(`UPDATE mahasiswa SET sks = ? WHERE npm = ?`, [before, S.npm]);
      }, reads);
    } else {
      await warnsThenBlocks(`${p}, empty alamat perusahaan`, { ...base, breakIt: () => setCol("pengajuan_disposisi_pembimbing", "alamat_perusahaan", S.disp.id, ""), fields: "Alamat perusahaan:MAHASISWA", message: /Alamat perusahaan/ });
      await warnsThenBlocks(`${p}, calon pembimbing gone`, { ...base, breakIt: () => setCol("pengajuan_disposisi_pembimbing", "pembimbing2_diajukan_nidn", S.disp.id, null), fields: "Nama calon pembimbing 2 yang diajukan:MAHASISWA", message: /Nama calon pembimbing 2 yang diajukan/ });
    }
    await staysQuiet(`${p}, attempt ended`, ended(S, problem.mahasiswaTtd(S)), reads);

    const dup = await formulirEarlyWarnings(fakeDuplicateNames, S.disp.id);
    check(`${p}: duplicate dosen name is a warning (NAMA_GANDA)`, sigList({ sig: dup.missingSignatures }) === "Kaprodi:NAMA_GANDA" && dup.missingFields.length === 0, dup);
    const blocked = await loadFormulirInputs(fakeDuplicateNames, S.disp.id, { pembimbing1Nidn: P1, pembimbing2Nidn: P2 }).catch((e) => e);
    check(`${p}: the real loader still refuses a duplicate name with 409`, blocked.statusCode === 409 && /nama yang sama di SIMIKO/.test(blocked.message), blocked.message);
  }

  // Pembimbing 1's stage is SUBMITTED: the next click is the final acceptance.
  async function konsultasiWarnings(S, st1, st2) {
    const reads = [
      ["Pembimbing 1", () => api("GET", `/lecturer/outline-consultations/${st1.id}`, t1)],
      ["Pembimbing 2", () => api("GET", `/lecturer/outline-consultations/${st2.id}`, t2)],
      ["student", () => api("GET", `/outline-consultations/me/${S.outlineId}`, S.token)],
    ];
    const act = () => api("POST", `/lecturer/outline-consultations/${st1.id}/reviews`, t1, { decisionStatus: "ACCEPTED", catatanKartu: "Outline disetujui" });
    const untouched = async () => [
      await one(`SELECT is_completed, file_name FROM kartu_konsultasi_outline WHERE outline_id = ?`, [S.outlineId]),
      await count(`SELECT COUNT(*) n FROM konsultasi_outline_review WHERE konsultasi_outline_stage_id IN (?, ?)`, [st1.id, st2.id]),
      await count(`SELECT COUNT(*) n FROM pengajuan_sk_penelitian WHERE outline_id = ?`, [S.outlineId]),
    ];
    const p = `${S.key} konsultasi`;
    for (const [who, read] of reads) {
      const w = warningsOf(await read());
      check(`${p}: complete data -> no warning on the ${who} page`, isEmpty(w), w);
    }

    // The Halaman Persetujuan is made at the acceptance only while an SK window is open (A); for B it
    // blocks later, at SK init (checked there).
    const halaman = S.seminar ? { reads } : { reads, act, untouched };
    await warnsThenBlocks(`${p}, Kaprodi signature`, { ...halaman, breakIt: problem.kaprodiTtd(S), sig: "Kaprodi:KAPRODI", message: /tanda tangan.*Kaprodi \(E2E Staf Tanpa TTD\)/ });
    await warnsThenBlocks(`${p}, student signature`, { ...halaman, breakIt: problem.mahasiswaTtd(S), sig: "Mahasiswa:MAHASISWA", message: /tanda tangan.*Mahasiswa/ });

    // Pembimbing 2 leaves; only the pages of those who can still open them.
    const tanpaP2 = reads.filter(([who]) => who !== "Pembimbing 2");
    await warnsThenBlocks(`${p}, Pembimbing 2 signature (header and paraf, listed once)`, {
      reads: tanpaP2,
      act,
      untouched,
      breakIt: async () => {
        const a = await setCol("outline", "pembimbing2_nidn", S.outlineId, noSigDosen.nidn);
        const b = await setCol("konsultasi_outline_stage", "pembimbing_nidn", st2.id, noSigDosen.nidn);
        return async () => {
          await a();
          await b();
        };
      },
      sig: "Pembimbing 2:DOSEN",
      message: /Pembimbing 2 \(.*Paraf 1 \(Pembimbing 2\)/,
    });
    await warnsThenBlocks(`${p}, empty program studi`, { reads, act, untouched, breakIt: () => setCol("program_studi", "nama", S.prodi, ""), fields: "Program studi:ADMIN", message: /Kartu Konsultasi Outline belum dapat dibuat.*Program studi/ });

    await staysQuiet(`${p}, inactive student (neither document checks it)`, problem.mahasiswaTidakAktif(S), reads.filter(([who]) => who !== "student"));
    await staysQuiet(`${p}, attempt ended`, ended(S, problem.kaprodiTtd(S)), reads);

    const dup = await earlyWarnings(() => loadHalamanChecks(fakeDuplicateNames, S.outlineId, signatureReader(fakeDuplicateNames, { presenceOnly: true })));
    check(`${p}: duplicate dosen name is a warning (NAMA_GANDA)`, sigList({ sig: dup.missingSignatures }) === "Kaprodi:NAMA_GANDA", dup);
    const blocked = await loadHalamanChecks(fakeDuplicateNames, S.outlineId, signatureReader(fakeDuplicateNames)).catch((e) => e);
    check(`${p}: the real loader still refuses a duplicate name with 409`, blocked.statusCode === 409, blocked.message);
    return reads;
  }

  async function skWarnings(S, verifySk, untouched) {
    const detail = `/sk-penelitian/${S.outlineId}`;
    const reads = [["Sekretariat SK", () => api("GET", detail, sekToken)]];
    const base = { reads, act: verifySk, untouched };
    const p = `${S.key} SK`;
    const fakultasId = (await one(`SELECT fakultas_id f FROM program_studi WHERE id = ?`, [S.prodi])).f;
    const clean = warningsOf(await reads[0][1]());
    check(`${p}: complete data -> no warning`, isEmpty(clean), clean);

    await warnsThenBlocks(`${p}, Dekan signature`, { ...base, breakIt: () => setCol("fakultas", "dekan_staff_usr_id", fakultasId, NO_SIG_STAFF), adminCheck: { scope: `fakultas ${fakultasId}`, code: "NAMA_TIDAK_COCOK" }, sig: "Dekan:DEKAN", message: /tanda tangan.*Dekan \(E2E Staf Tanpa TTD\)/ });
    await warnsThenBlocks(`${p}, Kaprodi signature`, { ...base, breakIt: problem.kaprodiTtd(S), sig: "Kaprodi:KAPRODI", message: /tanda tangan.*Kaprodi/ });
    await warnsThenBlocks(`${p}, student signature`, { ...base, breakIt: problem.mahasiswaTtd(S), sig: "Mahasiswa:MAHASISWA", message: /tanda tangan.*Mahasiswa/ });
    await warnsThenBlocks(`${p}, inactive student (shown once)`, { ...base, breakIt: problem.mahasiswaTidakAktif(S), sig: "Mahasiswa:MAHASISWA_TIDAK_AKTIF", status: 409, message: /tidak aktif/ });
    await warnsThenBlocks(`${p}, empty kode prodi`, { ...base, breakIt: () => setCol("program_studi", "kode", S.prodi, ""), adminCheck: { scope: `prodi ${S.prodi}`, code: "DATA_PRODI_KOSONG" }, fields: "Kode program studi:ADMIN", message: S.seminar ? /SK Penunjukan Pembimbing Seminar Bisnis Digital.*Kode program studi/ : /SK Penunjukan Pembimbing belum.*Kode program studi/ });
    await warnsThenBlocks(`${p}, no Dekan`, { ...base, breakIt: () => setCol("fakultas", "dekan_staff_usr_id", fakultasId, null), adminCheck: { scope: `fakultas ${fakultasId}`, code: "DEKAN_BELUM_ADA" }, fields: "Dekan fakultas:ADMIN", message: "Dekan belum dikonfigurasi untuk fakultas ini" });
    if (!S.seminar) {
      await warnsThenBlocks(`${p}, empty nama perusahaan (two letters, listed once)`, { ...base, breakIt: () => setCol("pengajuan_disposisi_pembimbing", "nama_perusahaan", S.disp.id, ""), fields: "Nama perusahaan:ADMIN", message: /Surat Keterangan.*Nama perusahaan/ });
    }
    await staysQuiet(`${p}, attempt ended`, ended(S, problem.mahasiswaTtd(S)), reads);
    await staysQuiet(`${p}, read by someone who can't verify`, problem.kaprodiTtd(S), [["student SK", () => api("GET", detail, S.token)]]);
    return reads;
  }

  section("early warnings: one list of problems, each once");
  {
    const merged = collectDocumentProblems([
      { inactiveMahasiswa: true, npm: "1", nama: "X" },
      { signatures: [{ role: "Mahasiswa", nama: "X", kind: "MAHASISWA", signatureImage: false }, { role: "Pembimbing 1", nidn: "9", kind: "DOSEN", signatureImage: null }] },
      { signatures: [{ role: "Paraf 1 (Pembimbing 1)", nidn: "9", kind: "DOSEN", signatureImage: "" }, { role: "Kaprodi", kind: "KAPRODI", signatureImage: PNG_DATA_URL }] },
    ]);
    check("inactive student replaces the signature line, a dosen is listed once", sigList({ sig: merged.missingSignatures }) === "Mahasiswa:MAHASISWA_TIDAK_AKTIF,Pembimbing 1:DOSEN", merged);
    const gone = await earlyWarnings(async () => {
      throw Object.assign(new Error("Pengajuan tidak ditemukan"), { statusCode: 404 });
    });
    check("a missing record is a warning, not a failed page", gone.missingFields[0]?.label === "Pengajuan tidak ditemukan", gone);
    const crash = await earlyWarnings(async () => {
      throw new Error("db down");
    }).catch((e) => e.message);
    check("an unexpected error is not hidden", crash === "db down", crash);
  }

  await openPeriod();
  const noTokenRes = await api("GET", "/outlines/latest", null);
  expectRes("no token -> 401", noTokenRes, 401);

  // ---------- 1+2: outline ----------
  for (const S of [A, B]) {
    section(`${S.key} (${S.label}): outline`);
    const bad = await api("POST", "/outlines", S.token, { judul: "Judul E2E", fileOutline: { a: 1 }, fileOutlineName: "x.pdf" });
    expectRes("outline create with non-string file -> 400", bad, 400);
    check("outline: nothing stored after non-string file", (await count(`SELECT COUNT(*) n FROM outline WHERE npm = ?`, [S.npm])) === 0);

    const created = await api("POST", "/outlines", S.token, { judul: `Judul E2E ${S.key} tahap awal`, fileOutline: PDF_B64, fileOutlineName: "x.pdf" });
    expectRes("outline create -> 201", created, 201);
    S.outlineId = (await one(`SELECT id FROM outline WHERE npm = ? ORDER BY id DESC LIMIT 1`, [S.npm]))?.id;
    check("outline row created SUBMITTED with cohort", (await one(`SELECT status, cohort_tahun_akademik c FROM outline WHERE id = ?`, [S.outlineId]))?.status === "SUBMITTED");
    expectRes("outline create twice -> 409", await api("POST", "/outlines", S.token, { judul: "Judul kedua", fileOutline: PDF_B64, fileOutlineName: "x.pdf" }), 409);
    check("outline: still exactly one", (await count(`SELECT COUNT(*) n FROM outline WHERE npm = ?`, [S.npm])) === 1);

    expectRes("kaprodi review with 5001-char note -> 400", await api("PATCH", `/outlines/${S.outlineId}/review`, S.kToken, { status: "NEED_REVISION", decisionNote: "x".repeat(5001) }), 400);
    check("outline still SUBMITTED after bad review", (await one(`SELECT status FROM outline WHERE id = ?`, [S.outlineId])).status === "SUBMITTED");
    expectRes("kaprodi NEED_REVISION -> 200", await api("PATCH", `/outlines/${S.outlineId}/review`, S.kToken, { status: "NEED_REVISION", decisionNote: "Perbaiki rumusan masalah" }), 200);
    check("outline NEED_REVISION", (await one(`SELECT status FROM outline WHERE id = ?`, [S.outlineId])).status === "NEED_REVISION");
    expectRes("student resubmit without file -> 400", await api("PATCH", `/outlines/${S.outlineId}`, S.token, { judul: "Judul revisi" }), 400);
    const badResub = await api("PATCH", `/outlines/${S.outlineId}`, S.token, { fileOutline: { a: 1 }, fileOutlineName: "y.pdf" });
    expectRes("student resubmit with non-string file -> 400 (nothing stored)", badResub, 400);
    const subsBefore = await count(`SELECT COUNT(*) n FROM outline_submissions WHERE outline_id = ?`, [S.outlineId]);
    expectRes("student resubmit with file -> 200", await api("PATCH", `/outlines/${S.outlineId}`, S.token, { judul: S.judul, fileOutline: PDF_B64, fileOutlineName: "y.pdf" }), 200);
    check("outline: new submission version stored, status SUBMITTED",
      (await count(`SELECT COUNT(*) n FROM outline_submissions WHERE outline_id = ?`, [S.outlineId])) === subsBefore + 1 &&
        (await one(`SELECT status FROM outline WHERE id = ?`, [S.outlineId])).status === "SUBMITTED");
    expectRes("kaprodi ACCEPTED -> 200", await api("PATCH", `/outlines/${S.outlineId}/review`, S.kToken, { status: "ACCEPTED" }), 200);
    check("outline ACCEPTED", (await one(`SELECT status FROM outline WHERE id = ?`, [S.outlineId])).status === "ACCEPTED");
    expectRes("kaprodi review again -> 409", await api("PATCH", `/outlines/${S.outlineId}/review`, S.kToken, { status: "ACCEPTED" }), 409);
  }

  // ---------- 3: disposisi ----------
  const pdfFileLike = (table, idCol, id, type) =>
    one(`SELECT COUNT(*) n, MAX(LEFT(file_content, 7) = 'JVBERi0') isPdf FROM ${table} WHERE ${idCol} = ? AND file_type = ?`, [id, type]);

  section("A (INF/Skripsi): disposisi");
  {
    const S = A;
    const base = { outlineId: S.outlineId, noHp: "081234567890", pembimbing1DiajukanNidn: P1, pembimbing2DiajukanNidn: P2, perluSuratPengantar: true, namaPerusahaan: "PT E2E Maju Jaya", alamatPerusahaan: "Jl. Contoh No. 1, Jakarta", fileTranskrip: PDF_B64, fileTranskripName: "transkrip.pdf" };
    expectRes("disposisi alamat 300 chars -> 400 (255 limit)", await api("POST", "/pengajuan-disposisi-pembimbing", S.token, { ...base, alamatPerusahaan: "a".repeat(300) }), 400, "Alamat perusahaan maksimal 255 karakter");
    expectRes("disposisi non-string transkrip -> 400", await api("POST", "/pengajuan-disposisi-pembimbing", S.token, { ...base, fileTranskrip: { a: 1 } }), 400);
    check("disposisi: nothing stored after the two rejected creates", (await count(`SELECT COUNT(*) n FROM pengajuan_disposisi_pembimbing WHERE npm = ?`, [S.npm])) === 0);
    expectRes("disposisi create -> 201", await api("POST", "/pengajuan-disposisi-pembimbing", S.token, base), 201);
    S.disp = await one(`SELECT id, status, nomor_sk_surat_pengantar n, syarat_transkrip FROM pengajuan_disposisi_pembimbing WHERE npm = ?`, [S.npm]);
    check("disposisi SUBMITTED, syarat_transkrip=0 (student never ticks), surat pengantar number set", S.disp?.status === "SUBMITTED" && Number(S.disp.syarat_transkrip) === 0 && !!S.disp.n, S.disp);
    expectRes("disposisi create twice -> 409", await api("POST", "/pengajuan-disposisi-pembimbing", S.token, base), 409);

    const rv = (token, id, body) => api("PATCH", `/pengajuan-disposisi-pembimbing/${id}/review`, token, body);
    expectRes("kaprodi disposisi NEED_REVISION without note -> 400", await rv(S.kToken, S.disp.id, { status: "NEED_REVISION", syaratTranskrip: false }), 400);
    expectRes("kaprodi disposisi NEED_REVISION -> 200", await rv(S.kToken, S.disp.id, { status: "NEED_REVISION", syaratTranskrip: false, catatanKaprodi: "Transkrip tidak terbaca" }), 200);
    check("disposisi NEED_REVISION, no formulir yet", (await one(`SELECT status FROM pengajuan_disposisi_pembimbing WHERE id = ?`, [S.disp.id])).status === "NEED_REVISION" &&
      (await count(`SELECT COUNT(*) n FROM pengajuan_disposisi_pembimbing_file WHERE pengajuan_disposisi_pembimbing_id = ? AND file_type = 'PENGAJUAN_DISPOSISI_PEMBIMBING'`, [S.disp.id])) === 0);
    expectRes("resubmit WITHOUT new transkrip -> 400", await api("PATCH", `/pengajuan-disposisi-pembimbing/${S.disp.id}/resubmit`, S.token, { noHp: "081234567891" }), 400, "Unggah ulang dokumen berikut sesuai catatan Kaprodi: File transkrip nilai");
    expectRes("resubmit with new transkrip -> 200", await api("PATCH", `/pengajuan-disposisi-pembimbing/${S.disp.id}/resubmit`, S.token, { fileTranskrip: PDF_B64, fileTranskripName: "transkrip2.pdf" }), 200);
    check("disposisi back to SUBMITTED", (await one(`SELECT status FROM pengajuan_disposisi_pembimbing WHERE id = ?`, [S.disp.id])).status === "SUBMITTED");

    // missing student signature at approval
    const approve = { status: "APPROVED", pembimbing1DitapkanNidn: P1, pembimbing2DitapkanNidn: P2, syaratTranskrip: true };
    await q(`UPDATE users SET signature_image = NULL WHERE id = ?`, [S.uid]);
    expectRes("approval without student signature -> 400 naming Mahasiswa", await rv(S.kToken, S.disp.id, approve), 400, /Mahasiswa/);
    check("disposisi still SUBMITTED, no formulir, no kartu", (await one(`SELECT status FROM pengajuan_disposisi_pembimbing WHERE id = ?`, [S.disp.id])).status === "SUBMITTED" &&
      (await count(`SELECT COUNT(*) n FROM pengajuan_disposisi_pembimbing_file WHERE pengajuan_disposisi_pembimbing_id = ? AND file_type = 'PENGAJUAN_DISPOSISI_PEMBIMBING'`, [S.disp.id])) === 0 &&
      (await count(`SELECT COUNT(*) n FROM kartu_konsultasi_outline WHERE outline_id = ?`, [S.outlineId])) === 0);
    await q(`UPDATE users SET signature_image = ? WHERE id = ?`, [PNG_DATA_URL, S.uid]);

    await disposisiWarnings(S, approve);

    expectRes("kaprodi APPROVED -> 200", await rv(S.kToken, S.disp.id, approve), 200);
    S.afterDisp = true;
    await staysQuiet("A disposisi, already APPROVED", problem.mahasiswaTtd(S), [["Kaprodi disposisi", () => api("GET", `/pengajuan-disposisi-pembimbing/${S.disp.id}`, S.kToken)]]);
    const f = await pdfFileLike("pengajuan_disposisi_pembimbing_file", "pengajuan_disposisi_pembimbing_id", S.disp.id, "PENGAJUAN_DISPOSISI_PEMBIMBING");
    check("formulir stored once and is a PDF", Number(f.n) === 1 && Number(f.isPdf) === 1, f);
    const row = await one(`SELECT status, disposisi_at, syarat_transkrip FROM pengajuan_disposisi_pembimbing WHERE id = ?`, [S.disp.id]);
    check("disposisi APPROVED, disposisi_at set, syarat_transkrip=1", row.status === "APPROVED" && !!row.disposisi_at && Number(row.syarat_transkrip) === 1, row);
    const o = await one(`SELECT pembimbing1_nidn p1, pembimbing2_nidn p2 FROM outline WHERE id = ?`, [S.outlineId]);
    check("outline.pembimbing1/2 set", o.p1 === P1 && o.p2 === P2, o);
    check("kartu + PEMBIMBING_2 stage created", (await count(`SELECT COUNT(*) n FROM kartu_konsultasi_outline WHERE outline_id = ?`, [S.outlineId])) === 1 &&
      (await count(`SELECT COUNT(*) n FROM konsultasi_outline_stage s JOIN kartu_konsultasi_outline k ON k.id = s.kartu_konsultasi_outline_id WHERE k.outline_id = ? AND s.stage = 'PEMBIMBING_2' AND s.pembimbing_nidn = ?`, [S.outlineId, P2])) === 1);
    expectRes("double review -> 409 'Pengajuan ini sudah direview' (not 404)", await rv(S.kToken, S.disp.id, approve), 409, "Pengajuan ini sudah direview");
  }

  section("B (BD/Seminar): disposisi");
  {
    const S = B;
    const base = { outlineId: S.outlineId, noHp: "081234567800", perluSuratPengantar: false, fileTranskrip: PNG_B64, fileTranskripName: "dpa.png", fileKtm: PNG_B64, fileKtmName: "ktm.png" };
    expectRes("Seminar disposisi with pembimbing -> 400", await api("POST", "/pengajuan-disposisi-pembimbing", S.token, { ...base, pembimbing1DiajukanNidn: P1, pembimbing2DiajukanNidn: P2 }), 400);
    expectRes("Seminar disposisi without KTM -> 400", await api("POST", "/pengajuan-disposisi-pembimbing", S.token, { ...base, fileKtm: undefined }), 400);
    check("disposisi: nothing stored after rejected creates", (await count(`SELECT COUNT(*) n FROM pengajuan_disposisi_pembimbing WHERE npm = ?`, [S.npm])) === 0);
    expectRes("Seminar disposisi create (png + KTM) -> 201", await api("POST", "/pengajuan-disposisi-pembimbing", S.token, base), 201);
    S.disp = await one(`SELECT id, status FROM pengajuan_disposisi_pembimbing WHERE npm = ?`, [S.npm]);
    check("Seminar disposisi has TRANSKRIP + KTM files", (await count(`SELECT COUNT(*) n FROM pengajuan_disposisi_pembimbing_file WHERE pengajuan_disposisi_pembimbing_id = ? AND file_type IN ('TRANSKRIP','KTM')`, [S.disp.id])) === 2);

    const rv = (id, body) => api("PATCH", `/pengajuan-disposisi-pembimbing/${id}/review`, S.kToken, body);
    expectRes("Seminar APPROVED with only 4 syarat -> 400", await rv(S.disp.id, { status: "APPROVED", pembimbing1DitapkanNidn: P1, pembimbing2DitapkanNidn: P2, syaratTranskrip: true, syaratKtm: false, syaratSksMin: true, syaratSimulasiBisnis: true, syaratNilaiD: true }), 400);
    expectRes("Seminar NEED_REVISION (KTM unticked) -> 200", await rv(S.disp.id, { status: "NEED_REVISION", catatanKaprodi: "KTM buram", syaratTranskrip: true, syaratKtm: false, syaratSksMin: true, syaratSimulasiBisnis: true, syaratNilaiD: true }), 200);
    expectRes("Seminar resubmit without KTM -> 400", await api("PATCH", `/pengajuan-disposisi-pembimbing/${S.disp.id}/resubmit`, S.token, { noHp: "081234567801" }), 400, /Fotocopy KTM/);
    expectRes("Seminar resubmit with pembimbing -> 400", await api("PATCH", `/pengajuan-disposisi-pembimbing/${S.disp.id}/resubmit`, S.token, { pembimbing1DiajukanNidn: P1 }), 400);
    expectRes("Seminar resubmit with new KTM -> 200", await api("PATCH", `/pengajuan-disposisi-pembimbing/${S.disp.id}/resubmit`, S.token, { fileKtm: PNG_B64, fileKtmName: "ktm2.png" }), 200);

    // two parallel approvals: exactly one wins
    const approve = { status: "APPROVED", pembimbing1DitapkanNidn: P1, pembimbing2DitapkanNidn: P2, syaratTranskrip: true, syaratKtm: true, syaratSksMin: true, syaratSimulasiBisnis: true, syaratNilaiD: true };
    await disposisiWarnings(S, approve);
    const [r1, r2] = await Promise.all([rv(S.disp.id, approve), rv(S.disp.id, approve)]);
    const statuses = [r1.status, r2.status].sort();
    check("2 parallel APPROVED -> exactly one 200 and one 409", statuses[0] === 200 && statuses[1] === 409, { statuses, m: [r1.message, r2.message] });
    const f = await pdfFileLike("pengajuan_disposisi_pembimbing_file", "pengajuan_disposisi_pembimbing_id", S.disp.id, "PENGAJUAN_DISPOSISI_PEMBIMBING");
    check("exactly one formulir file, and it is a PDF", Number(f.n) === 1 && Number(f.isPdf) === 1, f);
    check("kartu + PEMBIMBING_2 stage created exactly once", (await count(`SELECT COUNT(*) n FROM kartu_konsultasi_outline WHERE outline_id = ?`, [S.outlineId])) === 1 &&
      (await count(`SELECT COUNT(*) n FROM konsultasi_outline_stage s JOIN kartu_konsultasi_outline k ON k.id = s.kartu_konsultasi_outline_id WHERE k.outline_id = ?`, [S.outlineId])) === 1);
    check("disposisi_at set, outline pembimbing set", !!(await one(`SELECT disposisi_at FROM pengajuan_disposisi_pembimbing WHERE id = ?`, [S.disp.id])).disposisi_at &&
      (await one(`SELECT pembimbing1_nidn p FROM outline WHERE id = ?`, [S.outlineId])).p === P1);
  }

  // ---------- 4: konsultasi outline ----------
  const stageOf = (S, stage) =>
    one(`SELECT s.id, s.current_status st FROM konsultasi_outline_stage s JOIN kartu_konsultasi_outline k ON k.id = s.kartu_konsultasi_outline_id WHERE k.outline_id = ? AND s.stage = ?`, [S.outlineId, stage]);
  const submitConsult = (S, body) => api("POST", `/outline-consultations/me/${S.outlineId}/submissions`, S.token, body ?? { fileOutline: PDF_B64, fileOutlineName: "outline.pdf" });
  const reviewConsult = (token, stageId, body) => api("POST", `/lecturer/outline-consultations/${stageId}/reviews`, token, body);

  for (const S of [A, B]) {
    section(`${S.key} (${S.label}): konsultasi outline`);
    if (S.key === "B") await closePeriod(); // B finishes while the SK window is closed
    expectRes("submit with non-string file -> 400", await submitConsult(S, { fileOutline: { a: 1 }, fileOutlineName: "o.pdf" }), 400);
    expectRes("submit -> 201", await submitConsult(S), 201);
    expectRes("submit while SUBMITTED -> 409", await submitConsult(S), 409);
    const st2 = await stageOf(S, "PEMBIMBING_2");
    check("P2 stage SUBMITTED", st2?.st === "SUBMITTED", st2);
    expectRes("P2 review with 5001-char note -> 400", await reviewConsult(t2, st2.id, { decisionStatus: "NEED_REVISION", catatanKartu: "x".repeat(5001) }), 400);
    expectRes("P2 NEED_REVISION -> 200", await reviewConsult(t2, st2.id, { decisionStatus: "NEED_REVISION", catatanKartu: "Tambah tinjauan pustaka" }), 200);
    expectRes("P2 review again (nothing waiting) -> 409", await reviewConsult(t2, st2.id, { decisionStatus: "CONTINUE", catatanKartu: "ok" }), 409);
    expectRes("student resubmit after revision -> 201", await submitConsult(S), 201);
    const p1Notified = () => count(`SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND type = 'OUTLINE_CONSULTATION_SUBMITTED'`, [lec1]);
    const p1Before = await p1Notified();
    expectRes("P2 CONTINUE -> 200", await reviewConsult(t2, st2.id, { decisionStatus: "CONTINUE", catatanKartu: "Lanjut ke Pembimbing 1" }), 200);
    check("student told to upload for P1; P1 not notified while there is nothing to review",
      (await one(`SELECT message m FROM notifications WHERE user_id = ? AND type = 'OUTLINE_CONSULTATION_CONTINUE'`, [S.uid]))?.m === "Outline Anda disetujui Pembimbing 2. Silakan unggah outline untuk Pembimbing 1." && (await p1Notified()) === p1Before);
    const st1 = await stageOf(S, "PEMBIMBING_1");
    check("P1 stage opened WAITING_SUBMISSION", st1?.st === "WAITING_SUBMISSION", st1);
    expectRes("student submit to P1 -> 201", await submitConsult(S), 201);
    check("P1 notified once by that upload", (await p1Notified()) === p1Before + 1);
    const konsultasiReads = await konsultasiWarnings(S, st1, st2);

    if (S.key === "A") {
      check("period is open for A", true);
      const skBefore = await count(`SELECT COUNT(*) n FROM pengajuan_sk_penelitian WHERE outline_id = ?`, [S.outlineId]);
      expectRes("P1 ACCEPTED -> 200", await reviewConsult(t1, st1.id, { decisionStatus: "ACCEPTED", catatanKartu: "Outline disetujui" }), 200);
      check("no SK before", skBefore === 0);
    } else {
      expectRes("P1 ACCEPTED with SK period CLOSED -> 200", await reviewConsult(t1, st1.id, { decisionStatus: "ACCEPTED", catatanKartu: "Outline disetujui" }), 200);
    }
    const k = await one(`SELECT is_completed, LEFT(file_content, 7) = 'JVBERi0' isPdf, file_name FROM kartu_konsultasi_outline WHERE outline_id = ?`, [S.outlineId]);
    check("kartu is_completed=1 and kartu file is a PDF", Number(k.is_completed) === 1 && Number(k.isPdf) === 1, k);
    expectRes("submit after completion -> 409", await submitConsult(S), 409);
    await staysQuiet(`${S.key} konsultasi, already completed`, problem.kaprodiTtd(S), konsultasiReads);

    if (S.key === "A") {
      const sk = await one(`SELECT id, status FROM pengajuan_sk_penelitian WHERE outline_id = ?`, [S.outlineId]);
      check("A: SK auto-created SUBMITTED", sk?.status === "SUBMITTED", sk);
      S.sk = sk;
      const files = await q(`SELECT file_type, status FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ?`, [sk.id]);
      const types = files.map((f) => f.file_type).sort();
      check("A: SK has the 5 files incl. HALAMAN_PERSETUJUAN", files.length === 5 && types.includes("HALAMAN_PERSETUJUAN") && types.includes("TRANSKRIP_NILAI"), types);
      const hp = await one(`SELECT LEFT(file_content, 7) = 'JVBERi0' isPdf FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND file_type = 'HALAMAN_PERSETUJUAN'`, [sk.id]);
      check("A: HALAMAN_PERSETUJUAN is a PDF", Number(hp.isPdf) === 1);
    } else {
      check("B: no SK row while period closed", (await count(`SELECT COUNT(*) n FROM pengajuan_sk_penelitian WHERE outline_id = ?`, [S.outlineId])) === 0);
      check("B: notification SK_PENELITIAN_WAITING_PERIOD sent", (await count(`SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND type = 'SK_PENELITIAN_WAITING_PERIOD'`, [S.uid])) === 1);
      expectRes("B: init while period closed -> 409", await api("POST", `/sk-penelitian/${S.outlineId}/init`, S.token), 409);
      expectRes("B: submit before init -> 404", await api("POST", `/sk-penelitian/${S.outlineId}/submit`, S.token), 404);
      await openPeriod();
      // What the konsultasi pages warned about while the window was closed blocks here.
      const undoKaprodi = await problem.kaprodiTtd(S)();
      expectRes("B: init without the Kaprodi signature -> 400", await api("POST", `/sk-penelitian/${S.outlineId}/init`, S.token), 400, /tanda tangan.*Kaprodi/);
      await undoKaprodi();
      check("B: still no SK row", (await count(`SELECT COUNT(*) n FROM pengajuan_sk_penelitian WHERE outline_id = ?`, [S.outlineId])) === 0);
      const init = await api("POST", `/sk-penelitian/${S.outlineId}/init`, S.token);
      expectRes("B: init after reopening -> 201", init, 201);
      S.sk = await one(`SELECT id, status FROM pengajuan_sk_penelitian WHERE outline_id = ?`, [S.outlineId]);
      check("B: SK DRAFT with HALAMAN_PERSETUJUAN only", S.sk?.status === "DRAFT" && (await count(`SELECT COUNT(*) n FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND file_type = 'HALAMAN_PERSETUJUAN'`, [S.sk.id])) === 1);
      expectRes("B: init twice -> 409", await api("POST", `/sk-penelitian/${S.outlineId}/init`, S.token), 409);
      expectRes("B: submit -> 200", await api("POST", `/sk-penelitian/${S.outlineId}/submit`, S.token), 200);
      const files = await q(`SELECT file_type FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ?`, [S.sk.id]);
      check("B: SK SUBMITTED with 5 files", (await one(`SELECT status FROM pengajuan_sk_penelitian WHERE id = ?`, [S.sk.id])).status === "SUBMITTED" && files.length === 5, files.map((f) => f.file_type));
    }
  }

  // ---------- 5: sekretariat ----------
  const skFileCount = (S) => count(`SELECT COUNT(*) n FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ?`, [S.sk.id]);
  const skRow = (S) => one(`SELECT status, nomor_surat, jenis_sk FROM pengajuan_sk_penelitian WHERE id = ?`, [S.sk.id]);
  const preview = async (S) => (await api("GET", `/sk-penelitian/${S.outlineId}`, sekToken)).data?.sk?.nomor_surat_perkiraan;
  const verify = (S, body) => api("PATCH", `/sk-penelitian/${S.outlineId}/verify`, sekToken, body);
  const fileStatus = (S, type, status) => api("PATCH", `/sk-penelitian/${S.outlineId}/files/${type}/status`, sekToken, { status });

  for (const S of [A, B]) {
    section(`${S.key} (${S.label}): SK Penulisan review`);
    const get = await api("GET", `/sk-penelitian/${S.outlineId}`, sekToken);
    const pv = get.data?.sk?.nomor_surat_perkiraan;
    check("GET returns nomor_surat_perkiraan with the right code", get.status === 200 && typeof pv === "string" && pv.includes(`/${S.kode}/`), { status: get.status, pv });
    const stuGet = await api("GET", `/sk-penelitian/${S.outlineId}`, S.token);
    check("student GET has no nomor_surat_perkiraan", stuGet.status === 200 && stuGet.data?.sk?.nomor_surat_perkiraan == null);

    expectRes("file review of auto-verified file type -> 400", await fileStatus(S, "HALAMAN_PERSETUJUAN", "NEED_REUPLOAD"), 400);
    expectRes("VERIFY NEED_REVISION with no file marked -> 400", await verify(S, { action: "NEED_REVISION", catatanSekretariat: "x" }), 400);
    expectRes("file TRANSKRIP_NILAI NEED_REUPLOAD -> 200", await fileStatus(S, "TRANSKRIP_NILAI", "NEED_REUPLOAD"), 200);
    expectRes("VERIFY NEED_REVISION without note -> 400", await verify(S, { action: "NEED_REVISION" }), 400);
    expectRes("VERIFY NEED_REVISION -> 200", await verify(S, { action: "NEED_REVISION", catatanSekretariat: "Transkrip kurang jelas" }), 200);
    check("SK NEED_REVISION", (await skRow(S)).status === "NEED_REVISION");

    if (S.key === "B") {
      const before = await skFileCount(S);
      expectRes("B resubmit with .xlsx -> 400 (Seminar is PDF/JPG/PNG)", await api("POST", `/sk-penelitian/${S.outlineId}/resubmit`, S.token, { files: [{ fileType: "TRANSKRIP_NILAI", content: XLSX_B64, name: "dpa.xlsx" }] }), 400);
      check("B: SK still NEED_REVISION, file count unchanged", (await skRow(S)).status === "NEED_REVISION" && (await skFileCount(S)) === before);
      expectRes("B resubmit with png -> 200", await api("POST", `/sk-penelitian/${S.outlineId}/resubmit`, S.token, { files: [{ fileType: "TRANSKRIP_NILAI", content: PNG_B64, name: "dpa2.png" }] }), 200);
    } else {
      expectRes("A resubmit with non-string content -> 400", await api("POST", `/sk-penelitian/${S.outlineId}/resubmit`, S.token, { files: [{ fileType: "TRANSKRIP_NILAI", content: { a: 1 }, name: "t.pdf" }] }), 400);
      expectRes("A resubmit of a file type not asked again -> 400", await api("POST", `/sk-penelitian/${S.outlineId}/resubmit`, S.token, { files: [{ fileType: "KARTU_KONSULTASI_OUTLINE", content: PDF_B64, name: "t.pdf" }] }), 400);
      expectRes("A resubmit with pdf -> 200", await api("POST", `/sk-penelitian/${S.outlineId}/resubmit`, S.token, { files: [{ fileType: "TRANSKRIP_NILAI", content: PDF_B64, name: "t3.pdf" }] }), 200);
    }
    check("SK SUBMITTED again, transkrip SUBMITTED", (await skRow(S)).status === "SUBMITTED" && (await one(`SELECT status FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND file_type = 'TRANSKRIP_NILAI'`, [S.sk.id])).status === "SUBMITTED");
    expectRes("VERIFY before the transkrip is VERIFIED -> 400", await verify(S, { action: "VERIFY" }), 400);
    expectRes("file TRANSKRIP_NILAI VERIFIED -> 200", await fileStatus(S, "TRANSKRIP_NILAI", "VERIFIED"), 200);

    section(`${S.key} (${S.label}): SK VERIFY failure cases (no partial write)`);
    const snap = async () => ({ sk: await skRow(S), files: await skFileCount(S), skripsi: await count(`SELECT COUNT(*) n FROM skripsi WHERE outline_id = ?`, [S.outlineId]) });
    const assertUntouched = async (name, before) => {
      const after = await snap();
      check(`${name}: SK still SUBMITTED, no nomor_surat, same file count, no skripsi`,
        after.sk.status === "SUBMITTED" && after.sk.nomor_surat == null && after.files === before.files && after.skripsi === 0, { before, after });
    };

    let before = await snap();
    const skReads = await skWarnings(S, () => verify(S, { action: "VERIFY" }), snap);
    const pv1 = await preview(S);
    expectRes("VERIFY with wrong expectedNomorSurat -> 409 'Nomor SK berubah'", await verify(S, { action: "VERIFY", expectedNomorSurat: "999/UWDP-FTI/XXX/Skep-Skripsi/I/2020" }), 409, "Nomor SK berubah");
    await assertUntouched("wrong expected number", before);
    expectRes("VERIFY with non-string expectedNomorSurat -> 400", await verify(S, { action: "VERIFY", expectedNomorSurat: { a: 1 } }), 400);

    await q(`UPDATE users SET is_active = 0 WHERE id = ?`, [S.uid]);
    expectRes("VERIFY with inactive student -> 409 inactive message", await verify(S, { action: "VERIFY", expectedNomorSurat: pv1 }), 409, /tidak aktif/);
    await q(`UPDATE users SET is_active = 1 WHERE id = ?`, [S.uid]);
    await assertUntouched("inactive student", before);

    if (S.key === "A") {
      // The preview goes stale: another SK of this prodi/jenis/month now counts (starting-number row).
      const now = new Date();
      await q(`INSERT INTO sk_nomor_awal (program_studi_id, tahun, bulan, jenis_sk, nomor_awal) VALUES (?, ?, ?, ?, 50)`, [S.prodi, now.getFullYear(), now.getMonth() + 1, S.jenisSk]);
      expectRes("VERIFY with stale preview (number moved) -> 409 'Nomor SK berubah'", await verify(S, { action: "VERIFY", expectedNomorSurat: pv1 }), 409, "Nomor SK berubah");
      await assertUntouched("stale preview", before);
      const moved = await preview(S);
      check("preview moved to the new number", moved && moved !== pv1, { pv1, moved });
      await q(`DELETE FROM sk_nomor_awal WHERE program_studi_id = ? AND jenis_sk = ?`, [S.prodi, S.jenisSk]);
    }

    section(`${S.key} (${S.label}): SK VERIFY success`);
    const pv2 = await preview(S);
    if (S.key === "A") check("preview back to the original number", pv2 === pv1, { pv1, pv2 });
    const ok = await verify(S, { action: "VERIFY", expectedNomorSurat: pv2 });
    expectRes("VERIFY -> 200", ok, 200);
    const done = await skRow(S);
    await staysQuiet(`${S.key} SK, already COMPLETED`, problem.mahasiswaTtd(S), skReads);
    check("SK COMPLETED, nomor_surat equals the preview", done.status === "COMPLETED" && done.nomor_surat === pv2, { done, pv2 });
    check(`jenis_sk = ${S.jenisSk}`, done.jenis_sk === S.jenisSk, done);
    check(`nomor contains ${S.kode}`, (done.nomor_surat ?? "").includes(`/${S.kode}/`), done.nomor_surat);
    const gen = async (type) => one(`SELECT COUNT(*) n, MAX(LEFT(file_content, 7) = 'JVBERi0') isPdf, MAX(source) src, MAX(status) st FROM pengajuan_sk_penelitian_files WHERE pengajuan_sk_penelitian_id = ? AND file_type = ?`, [S.sk.id, type]);
    const wantTypes = ["SK_PENUNJUKAN_PEMBIMBING", "SURAT_PENYELESAIAN_SKRIPSI"];
    const perlu = Number((await one(`SELECT perlu_surat_pengantar p FROM pengajuan_disposisi_pembimbing WHERE outline_id = ?`, [S.outlineId])).p);
    if (perlu) wantTypes.push("SURAT_KETERANGAN", "SURAT_PENGANTAR_PENELITIAN");
    for (const type of wantTypes) {
      const g = await gen(type);
      check(`${type} stored once as a VERIFIED GENERATED PDF`, Number(g.n) === 1 && Number(g.isPdf) === 1 && g.src === "GENERATED" && g.st === "VERIFIED", g);
    }
    if (!perlu) {
      check("no SURAT_KETERANGAN / SURAT_PENGANTAR_PENELITIAN when perlu_surat_pengantar = 0", Number((await gen("SURAT_KETERANGAN")).n) === 0 && Number((await gen("SURAT_PENGANTAR_PENELITIAN")).n) === 0);
    }
    const sr = await one(`SELECT status, jalur FROM skripsi WHERE outline_id = ?`, [S.outlineId]);
    check(`skripsi created IN_PROGRESS with jalur ${S.jenisSk}`, sr?.status === "IN_PROGRESS" && sr?.jalur === S.jenisSk, sr);
    const before2 = await snap();
    expectRes("VERIFY again -> 409", await verify(S, { action: "VERIFY", expectedNomorSurat: pv2 }), 409);
    const after2 = await snap();
    check("second VERIFY changed nothing", after2.files === before2.files && after2.sk.nomor_surat === before2.sk.nomor_surat && after2.skripsi === 1, { before2, after2 });
    console.log("  (note: no PDF text extractor in node_modules, SK text content is not inspected)");
  }

  if (process.env.E2E_PDF_DIR) await savePdfs([A, B], process.env.E2E_PDF_DIR);

  await disposisiRegression({ kaprodiInf, kaprodiBd, P1, P2 });

  // ---------- concurrency smoke ----------
  section("concurrency smoke (connection pool, limit 3)");
  {
    const t0 = Date.now();
    const jobs = [];
    for (let i = 0; i < 6; i++) jobs.push(api("POST", `/sk-penelitian/${A.outlineId}/submit`, A.token));
    for (let i = 0; i < 6; i++) jobs.push(api("POST", `/outline-consultations/me/${A.outlineId}/submissions`, A.token, { fileOutline: PDF_B64, fileOutlineName: "outline.pdf" }));
    const res = await Promise.all(jobs);
    const total = Date.now() - t0;
    check("12 parallel requests all answered 409", res.every((r) => r.status === 409), res.map((r) => r.status));
    check("all answered within 20 s", res.every((r) => r.ms < 20000) && total < 20000, { total, max: Math.max(...res.map((r) => r.ms)) });
    check("server still healthy afterwards", (await fetch(BASE + "/health")).ok);
  }
}
