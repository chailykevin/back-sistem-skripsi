// E2E test for Konsultasi Skripsi: an INF student from Bab 1 to Bab 5, a Bisnis Digital student from Bab 1
// to the Seminar pause after Bab 3, and a second INF student whose skripsi Kaprodi ends halfway.
// Runs ONLY against a copy of the dev DB (it refuses the DB_NAME of .env). See README.md.
//   node scripts/e2e/snapshot.js backup <copy with "e2e" in its name>
//   DB_NAME=<copy> node scripts/e2e/konsultasi-skripsi.e2e.js
// E2E_PDF_DIR=<folder> also saves the generated kartu PDFs there, to look at them by eye.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const ROOT = path.resolve(__dirname, "../..");
const dotenv = require(ROOT + "/node_modules/dotenv");
const NORMAL_DB = dotenv.parse(fs.readFileSync(ROOT + "/.env")).DB_NAME;
dotenv.config({ path: ROOT + "/.env", quiet: true });
const mysql = require(ROOT + "/node_modules/mysql2/promise");
const jwt = require(ROOT + "/node_modules/jsonwebtoken");
const { hasSignature } = require(ROOT + "/src/utils/signature");

const PORT = Number(process.env.E2E_PORT ?? 3101);
const BASE = `http://127.0.0.1:${PORT}`;
if (PORT === 3001) throw new Error("Refusing to use port 3001 (dev server).");
if (process.env.DB_NAME === NORMAL_DB || !/e2e/i.test(process.env.DB_NAME ?? "")) {
  throw new Error(`Refusing to run on ${process.env.DB_NAME}: copy the DB with snapshot.js and pass DB_NAME=<copy with "e2e" in its name>.`);
}

const GENERIC_500 = "Terjadi kesalahan pada server. Silakan coba lagi atau hubungi admin.";
const MB = 1024 * 1024;
const pdfB64 = (tag) => Buffer.from(`%PDF-1.4\n% ${tag}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`).toString("base64");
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
      if (on) raw[y * (w * 4 + 1) + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}
const PNG_B64 = makePng();
const PNG_DATA_URL = "data:image/png;base64," + PNG_B64;

let pass = 0;
let fail = 0;
const failures = [];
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
}
const section = (t) => console.log(`\n== ${t}`);

let pool;
let server = null;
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
  return jwt.sign({ sub: String(userId), roles, userType }, process.env.JWT_SECRET, { expiresIn: "2h" });
}

// status 0 = no answer within the timeout.
async function api(method, url, token, body, { timeout = 60000, expect500 = false } = {}) {
  const logStart = serverLog().length;
  const t0 = Date.now();
  let res;
  let buf;
  try {
    res = await fetch(BASE + url, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    buf = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    return { status: 0, message: `no answer: ${err.message}`, ms: Date.now() - t0 };
  }
  let json = null;
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch (_) {}
  const out = { status: res.status, body: json, buf, data: json?.data, message: json?.message, errorCode: json?.errorCode, ms: Date.now() - t0 };
  if (out.message) allMessages.push({ req: `${method} ${url}`, status: out.status, message: out.message });
  if (out.status === 500 && !expect500) {
    await new Promise((r) => setTimeout(r, 100));
    serverErrors.push({ req: `${method} ${url}`, message: out.message, errorCode: json?.errorCode, stderr: serverLog().slice(logStart).trim().slice(0, 600) });
  }
  return out;
}

// expectRes(name, res, status or [statuses], messageRegexOrString?)
function expectRes(name, res, status, msg) {
  let ok = [].concat(status).includes(res.status);
  if (ok && msg) ok = msg instanceof RegExp ? msg.test(res.message ?? "") : (res.message ?? "").includes(msg);
  check(name, ok, { status: res.status, expectedStatus: status, message: res.message, ...(msg ? { expectedMessage: String(msg) } : {}) });
  return ok;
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

// The SIMIKO tables the app can write to (password reset) or read signatures from.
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
    report();
    process.exit(fail ? 1 : 0);
  }
})();

function report() {
  section("English-looking messages");
  const englishRe =
    /not found|\bOnly |\bInvalid|\brequired|Forbidden|Unauthorized|\bStage |\bfailed|\bmust be|\bcannot\b|\balready\b|\bsuccess|\berror\b|\bNo (signature|submission|active)\b|\bnot (allowed|assigned|reviewable)\b|\bsaved\b|initialized|\bis\b|\bare\b/i;
  const uniq = [...new Map(allMessages.filter((m) => englishRe.test(m.message)).map((m) => [`${m.status} ${m.message}`, m])).values()];
  if (!uniq.length) console.log("  none among", allMessages.length, "messages");
  uniq.forEach((m) => console.log(`  ENGLISH? [${m.status}] ${m.req} -> "${m.message}"`));
  check("no English-looking message in the run", uniq.length === 0, uniq.map((m) => `[${m.status}] ${m.message}`));

  section("500 responses");
  if (!serverErrors.length) console.log("  none");
  serverErrors.forEach((e) => console.log(`  500 ${e.req} body=${JSON.stringify(e.message)}\n    stderr: ${e.stderr.replace(/\n/g, "\n    ")}`));
  check("no unexpected 500 in the run", serverErrors.length === 0, serverErrors.map((e) => e.req));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log("\nFailures:");
    failures.forEach((f) => console.log(" - " + f));
  }
}

// ---------- PDF helpers ----------
const isPdf = (buf) => Buffer.isBuffer(buf) && buf.subarray(0, 5).toString() === "%PDF-";
const pageCount = (buf) => (buf.toString("latin1").match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;

const PDFTOTEXT = ["pdftotext", "C:/Program Files/Git/mingw64/bin/pdftotext.exe"].find((bin) => {
  try {
    execFileSync(bin, ["-v"], { stdio: "ignore" });
    return true;
  } catch (err) {
    return err.code !== "ENOENT";
  }
});
// The PDF's text without any whitespace (a wrapped line would otherwise break the search), or null when
// pdftotext (part of Git for Windows) isn't installed.
function pdfText(buf) {
  if (!PDFTOTEXT) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-kartu-"));
  try {
    const file = path.join(dir, "kartu.pdf");
    fs.writeFileSync(file, buf);
    execFileSync(PDFTOTEXT, ["-enc", "UTF-8", file, path.join(dir, "kartu.txt")], { stdio: "ignore" });
    return fs.readFileSync(path.join(dir, "kartu.txt"), "utf8").replace(/\s+/g, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const squash = (s) => String(s).replace(/\s+/g, "");
const tanggal = (value) =>
  new Intl.DateTimeFormat("id-ID", { day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Jakarta" }).format(new Date(value));
function checkPdfText(name, buf, expected) {
  const text = pdfText(buf);
  if (text === null) return console.log(`  SKIP ${name}: pdftotext not installed`);
  const missing = Object.entries(expected).filter(([, value]) => !value || !text.includes(squash(value)));
  check(name, missing.length === 0, { missing });
  return text;
}
function savePdf(folder, fileName, buf) {
  if (!process.env.E2E_PDF_DIR) return;
  const dir = path.join(process.env.E2E_PDF_DIR, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), buf);
  console.log("  saved " + path.join(dir, fileName));
}

// ---------- temporary breakage ----------
// Each break is [table, column, where, whereParams, value]; everything is put back afterwards.
async function withBroken(breaks, fn) {
  const undo = [];
  try {
    for (const [table, col, where, params, value] of breaks) {
      const row = await one(`SELECT ${col} v FROM ${table} WHERE ${where} LIMIT 1`, params);
      if (!row) throw new Error(`nothing to break in ${table} where ${where}`);
      undo.unshift(() => q(`UPDATE ${table} SET ${col} = ? WHERE ${where}`, [row.v, ...params]));
      await q(`UPDATE ${table} SET ${col} = ? WHERE ${where}`, [value, ...params]);
    }
    return await fn();
  } finally {
    for (const u of undo) await u();
  }
}

// ---------- "nothing written" ----------
const KARTU = "(SELECT id FROM kartu_konsultasi_skripsi WHERE skripsi_id = ?)";
const STAGES = `(SELECT id FROM konsultasi_skripsi_stage WHERE kartu_konsultasi_skripsi_id IN ${KARTU})`;
const REVIEWS = `(SELECT id FROM konsultasi_skripsi_review WHERE konsultasi_skripsi_stage_id IN ${STAGES})`;
const PENGAJUAN = "(SELECT id FROM pengajuan_sidang WHERE skripsi_id = ?)";
// Children first, so rewind() can delete in this order.
const STATE_TABLES = [
  ["pengajuan_sidang_files", `pengajuan_sidang_id IN ${PENGAJUAN}`],
  ["pengajuan_sidang_kaprodi", `pengajuan_sidang_id IN ${PENGAJUAN}`],
  ["pengajuan_sidang", "skripsi_id = ?"],
  ["konsultasi_skripsi_review_file", `konsultasi_skripsi_review_id IN ${REVIEWS}`],
  ["konsultasi_skripsi_review", `konsultasi_skripsi_stage_id IN ${STAGES}`],
  ["konsultasi_skripsi_submission", `konsultasi_skripsi_stage_id IN ${STAGES}`],
  ["konsultasi_skripsi_stage", `kartu_konsultasi_skripsi_id IN ${KARTU}`],
  ["kartu_konsultasi_skripsi", "skripsi_id = ?"],
  ["skripsi", "id = ?"],
];
// Every row a konsultasi write can touch for this skripsi, plus the notifications of everyone.
async function stateOf(S) {
  const rows = {};
  for (const [table, where] of STATE_TABLES) rows[table] = await q(`SELECT * FROM ${table} WHERE ${where} ORDER BY id`, [S.skripsiId]);
  rows.notifications = await q(`SELECT id FROM notifications ORDER BY id`);
  return rows;
}
const changedTables = (before, after) => Object.keys(before).filter((t) => JSON.stringify(before[t]) !== JSON.stringify(after[t]));
// Puts the rows back after a step that should have been refused wasn't, so the rest of the run still tests something.
async function rewind(S, before) {
  for (const [table, where] of STATE_TABLES) await q(`DELETE FROM ${table} WHERE ${where}`, [S.skripsiId]);
  for (const [table] of [...STATE_TABLES].reverse()) for (const row of before[table]) await q(`INSERT INTO ${table} SET ?`, [row]);
  await q(`DELETE FROM notifications WHERE id > ?`, [before.notifications.at(-1)?.id ?? 0]);
}
// The step must be refused with this status (and message), and nothing may be written.
async function refused(name, S, act, status, msg) {
  const before = await stateOf(S);
  const res = await act();
  expectRes(`${name} -> ${[].concat(status).join("/")}`, res, status, msg);
  const changed = changedTables(before, await stateOf(S));
  check(`${name}: nothing written`, changed.length === 0, { changed });
  if (changed.length) await rewind(S, before);
  return res;
}

async function createStudent({ npm, nama, prodiId, tahap, sks }) {
  await q(`INSERT INTO mahasiswa (npm, nama, sks, program_studi_id, tahap_tugas_akhir) VALUES (?, ?, ?, ?, ?)`, [npm, nama, sks, prodiId, tahap]);
  const uid = (await q(`INSERT INTO users (username, npm, is_active, signature_image) VALUES (?, ?, 1, ?)`, [npm, npm, PNG_DATA_URL])).insertId;
  const role = await one(`SELECT id FROM roles WHERE code = 'STUDENT'`);
  await q(`INSERT INTO user_roles (user_id, role_id, program_studi_id, is_active) VALUES (?, ?, ?, 1)`, [uid, role.id, prodiId]);
  return uid;
}

async function run() {
  // ---------- fixtures ----------
  section("fixtures");
  const userWithRole = async (code, where = "1 = 1", params = []) =>
    (await one(
      `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = ?
       WHERE u.is_active = 1 AND ${where} ORDER BY u.id LIMIT 1`,
      [code, ...params],
    ))?.id;
  const kaprodiOf = (prodiId) => userWithRole("KAPRODI", "u.staff_usr_id = (SELECT kaprodi_staff_usr_id FROM program_studi WHERE id = ?)", [prodiId]);
  const kaprodiInf = await kaprodiOf(7);
  const kaprodiBd = await kaprodiOf(9);
  const sekretariatId = await userWithRole("SEKRETARIAT");

  const dosen = await q(
    `SELECT d.nidn, d.nama, m.dsnTtd ttd,
            (SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1 JOIN roles r ON r.id = ur.role_id AND r.code = 'PEMBIMBING'
             WHERE u.nidn = d.nidn AND u.is_active = 1 ORDER BY u.id LIMIT 1) uid,
            (SELECT COUNT(DISTINCT b.program_studi_id) FROM dosen_bimbing_prodi b WHERE b.dosen_nidn = d.nidn AND b.program_studi_id IN (7, 9)) prodi
     FROM dosen d LEFT JOIN widya_miko.m_dosen m ON m.dsnId = d.nidn ORDER BY d.nidn`,
  );
  const [d1, d2] = dosen.filter((d) => d.uid && Number(d.prodi) === 2 && hasSignature(d.ttd));
  const outsider = dosen.find((d) => d.uid && hasSignature(d.ttd) && d !== d1 && d !== d2);
  const noSig = dosen.find((d) => d.uid && !hasSignature(d.ttd));
  const ready = kaprodiInf && kaprodiBd && sekretariatId && d1 && d2 && outsider && noSig;
  check("fixture: both Kaprodi, a Sekretariat user, two pembimbing for INF and BD, a third dosen, a dosen without a SIMIKO signature", ready);
  if (!ready) throw new Error("fixtures missing");

  // A staff account SIMIKO doesn't know, so it has no signature (widya_miko itself is never written).
  const NO_SIG_STAFF = "e2e-tanpa-ttd";
  await q(`INSERT IGNORE INTO staf (usr_id, nama, username) VALUES (?, 'E2E Staf Tanpa TTD', 'e2e-tanpa-ttd')`, [NO_SIG_STAFF]);

  const t1 = await tokenFor(d1.uid); // Pembimbing 1
  const t2 = await tokenFor(d2.uid); // Pembimbing 2
  const tOutsider = await tokenFor(outsider.uid);
  const tNoSig = await tokenFor(noSig.uid);
  const sekToken = await tokenFor(sekretariatId);

  const A = { key: "A", label: "INF Bab 1-5", npm: "E2E0011", nama: "E2E Mahasiswa Informatika", prodi: 7, kaprodi: kaprodiInf, seminar: false, judul: "Perancangan Sistem Informasi Administrasi Skripsi Berbasis Web dengan Metode Agile pada Fakultas Teknologi Informasi Universitas Widya Dharma Pontianak" };
  const B = { key: "B", label: "BD Seminar Bab 1-3", npm: "E2E0012", nama: "E2E Mahasiswa Bisnis Digital", prodi: 9, kaprodi: kaprodiBd, seminar: true, judul: "Analisis Strategi Pemasaran Digital melalui Media Sosial terhadap Keputusan Pembelian Konsumen pada UMKM Kuliner di Kota Pontianak" };
  const C = { key: "C", label: "INF diakhiri", npm: "E2E0013", nama: "E2E Mahasiswa Diakhiri", prodi: 7, kaprodi: kaprodiInf, seminar: false, judul: "Penerapan Algoritma Dijkstra pada Aplikasi Pencarian Rute Terpendek" };
  for (const S of [A, B, C]) {
    S.uid = await createStudent({ npm: S.npm, nama: S.nama, prodiId: S.prodi, tahap: S.seminar ? "SEMINAR_BISNIS_DIGITAL" : "SKRIPSI", sks: 140 });
    S.token = await tokenFor(S.uid);
    S.kToken = await tokenFor(S.kaprodi);
  }
  A.otherKaprodi = C.otherKaprodi = B.kToken;
  B.otherKaprodi = A.kToken;
  A.other = C.other = B.token;
  B.other = A.token;

  // SK window open; Skripsi sidang window open (A's draft gets it), Seminar window closed (B's draft has none).
  await q(`UPDATE outline_submission_period SET open_at = DATE_SUB(NOW(), INTERVAL 1 DAY), close_at = DATE_ADD(NOW(), INTERVAL 30 DAY) ORDER BY id DESC LIMIT 1`);
  await q(`UPDATE sidang_submission_period SET open_at = DATE_SUB(NOW(), INTERVAL 3 DAY), close_at = DATE_SUB(NOW(), INTERVAL 2 DAY)`);
  await q(`UPDATE sidang_submission_period SET close_at = DATE_ADD(NOW(), INTERVAL 30 DAY) WHERE jenis = 'SKRIPSI' ORDER BY id DESC LIMIT 1`);
  const openSidangPeriod = (await one(`SELECT id FROM sidang_submission_period WHERE close_at > NOW()`)).id;

  // ---------- to a COMPLETED SK, through the API ----------
  async function reachSk(S) {
    const must = async (name, promise, status) => {
      const res = await promise;
      if (res.status !== status) throw new Error(`${S.key} ${name}: ${res.status} ${res.message}`);
      return res;
    };
    await must("outline", api("POST", "/outlines", S.token, { judul: S.judul, fileOutline: pdfB64("outline"), fileOutlineName: "outline.pdf" }), 201);
    S.outlineId = (await one(`SELECT id FROM outline WHERE npm = ?`, [S.npm])).id;
    await must("outline review", api("PATCH", `/outlines/${S.outlineId}/review`, S.kToken, { status: "ACCEPTED" }), 200);
    await must(
      "disposisi",
      api("POST", "/pengajuan-disposisi-pembimbing", S.token, {
        outlineId: S.outlineId,
        noHp: "081234567890",
        perluSuratPengantar: false,
        ...(S.seminar
          ? { fileTranskrip: PNG_B64, fileTranskripName: "dpa.png", fileKtm: PNG_B64, fileKtmName: "ktm.png" }
          : { pembimbing1DiajukanNidn: d1.nidn, pembimbing2DiajukanNidn: d2.nidn, fileTranskrip: pdfB64("transkrip"), fileTranskripName: "transkrip.pdf" }),
      }),
      201,
    );
    const disp = await one(`SELECT id FROM pengajuan_disposisi_pembimbing WHERE npm = ?`, [S.npm]);
    await must(
      "disposisi approval",
      api("PATCH", `/pengajuan-disposisi-pembimbing/${disp.id}/review`, S.kToken, {
        status: "APPROVED",
        pembimbing1DitapkanNidn: d1.nidn,
        pembimbing2DitapkanNidn: d2.nidn,
        syaratTranskrip: true,
        ...(S.seminar && { syaratKtm: true, syaratSksMin: true, syaratSimulasiBisnis: true, syaratNilaiD: true }),
      }),
      200,
    );
    for (const [who, token, decisionStatus] of [["PEMBIMBING_2", t2, "CONTINUE"], ["PEMBIMBING_1", t1, "ACCEPTED"]]) {
      await must(`outline to ${who}`, api("POST", `/outline-consultations/me/${S.outlineId}/submissions`, S.token, { fileOutline: pdfB64("outline"), fileOutlineName: "outline.pdf" }), 201);
      const st = await one(`SELECT s.id FROM konsultasi_outline_stage s JOIN kartu_konsultasi_outline k ON k.id = s.kartu_konsultasi_outline_id WHERE k.outline_id = ? AND s.stage = ?`, [S.outlineId, who]);
      await must(`outline ${who} review`, api("POST", `/lecturer/outline-consultations/${st.id}/reviews`, token, { decisionStatus, catatanKartu: "Outline disetujui" }), 200);
    }
    await must("transkrip", api("PATCH", `/sk-penelitian/${S.outlineId}/files/TRANSKRIP_NILAI/status`, sekToken, { status: "VERIFIED" }), 200);
    await must("SK verify", api("PATCH", `/sk-penelitian/${S.outlineId}/verify`, sekToken, { action: "VERIFY" }), 200);
    S.sk = await one(`SELECT id, status, nomor_surat FROM pengajuan_sk_penelitian WHERE outline_id = ?`, [S.outlineId]);
    const skripsi = await one(`SELECT id, status, jalur FROM skripsi WHERE outline_id = ?`, [S.outlineId]);
    S.skripsiId = skripsi.id;
    S.base = `/skripsi-consultations/${S.skripsiId}`;
    check(`${S.key}: SK COMPLETED through the API, skripsi IN_PROGRESS`, S.sk.status === "COMPLETED" && !!S.sk.nomor_surat && skripsi.status === "IN_PROGRESS" && skripsi.jalur === (S.seminar ? "SEMINAR_BISNIS_DIGITAL" : "SKRIPSI"), { sk: S.sk, skripsi });
  }
  for (const S of [A, B, C]) await reachSk(S);

  // ---------- helpers ----------
  const stageOf = (S, bab, who) =>
    one(
      `SELECT s.id, s.current_status st, s.current_submission_no no, s.pembimbing_nidn nidn FROM konsultasi_skripsi_stage s
       JOIN kartu_konsultasi_skripsi k ON k.id = s.kartu_konsultasi_skripsi_id WHERE k.skripsi_id = ? AND s.chapter_group = ? AND s.stage = ?`,
      [S.skripsiId, bab, who],
    );
  const stageList = async (S) =>
    (await q(
      `SELECT s.chapter_group b, s.stage w, s.current_status st FROM konsultasi_skripsi_stage s JOIN kartu_konsultasi_skripsi k ON k.id = s.kartu_konsultasi_skripsi_id
       WHERE k.skripsi_id = ? ORDER BY s.id`,
      [S.skripsiId],
    )).map((s) => `${s.b.replace("BAB_", "")}${s.w === "PEMBIMBING_2" ? "P2" : "P1"}:${s.st}`);
  const kartuOf = (S) => one(`SELECT * FROM kartu_konsultasi_skripsi WHERE skripsi_id = ?`, [S.skripsiId]);
  const submit = (S, body, token = S.token, opts) =>
    api("POST", `${S.base}/submissions`, token, body ?? { fileContent: pdfB64(`bab ${S.key}`), fileName: "bab.pdf" }, opts);
  const review = (token, stageId, body, opts) => api("POST", `/lecturer/skripsi-consultations/${stageId}/reviews`, token, body, opts);
  const notifCount = (userId, type) => count(`SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND type = ?`, [userId, type]);
  const ok = (P) => (P === "PEMBIMBING_2" ? "CONTINUE" : "ACCEPTED");
  const tokenOf = (P) => (P === "PEMBIMBING_2" ? t2 : t1);
  const reviewFile = (tag, name = "catatan-pembimbing.pdf") => ({ reviewFile: pdfB64(tag), reviewFileName: name });

  // One pembimbing's part of a bab: `notes` are revision rounds, then the acceptance unless hold is set
  // (stage left SUBMITTED, waiting for the acceptance).
  async function passStage(S, bab, who, notes = [], { hold = false } = {}) {
    const st = await stageOf(S, bab, who);
    let good = st?.st === "WAITING_SUBMISSION";
    for (const note of [...notes, null]) {
      const sub = await submit(S);
      good &&= sub.status === 201 && sub.data.chapterGroup === bab && sub.data.stage === who;
      if (note === null && hold) break;
      const body = note === null ? { decisionStatus: ok(who), catatanKartu: `${bab.replace("BAB_", "Bab ")} sudah baik, disetujui` } : { decisionStatus: "NEED_REVISION", catatanKartu: note };
      good &&= (await review(tokenOf(who), st.id, body)).status === 200;
    }
    check(`${S.key} ${bab} ${who}: ${notes.length} revision round(s)${hold ? ", then waiting for the acceptance" : " then accepted"}`, good, await stageList(S));
    return st;
  }

  // ---------- 4+5+6: before and during Bab 1 ----------
  section("A: starting the konsultasi");
  {
    const S = A;
    await refused("upload before the konsultasi is started", S, () => submit(S), [404, 409]);
    await withBroken([["pengajuan_sk_penelitian", "status", "id = ?", [S.sk.id], "SUBMITTED"]], () =>
      refused("start while the SK is not finished yet", S, () => api("POST", `${S.base}/init`, S.token), 409, /SK/),
    );
    await refused("another student starts it", S, () => api("POST", `${S.base}/init`, S.other), [403, 404, 409]);
    await refused("a dosen starts it", S, () => api("POST", `${S.base}/init`, t1), 403);
    await refused("start without login", S, () => api("POST", `${S.base}/init`, null), 401);
    await refused("start with an invalid id", S, () => api("POST", `/skripsi-consultations/abc/init`, S.token), 400);
    const two = await Promise.all([1, 2].map(() => api("POST", `${S.base}/init`, S.token)));
    check("double click on start: one 201, one 409", two.map((r) => r.status).sort().join() === "201,409", two.map((r) => [r.status, r.message]));
    check("one kartu, only the Bab 1 Pembimbing 2 stage, waiting for a file", (await stageList(S)).join() === "1P2:WAITING_SUBMISSION" && (await count(`SELECT COUNT(*) n FROM kartu_konsultasi_skripsi WHERE skripsi_id = ?`, [S.skripsiId])) === 1, await stageList(S));
    await refused("start again", S, () => api("POST", `${S.base}/init`, S.token), 409);
  }
  for (const S of [B, C]) expectRes(`${S.key}: start -> 201`, await api("POST", `${S.base}/init`, S.token), 201);

  section("A Bab 1: uploads (bad input, wrong person, wrong order)");
  const overLimit = Buffer.alloc(10 * MB + 1, "a").toString("base64");
  const longNote = "x".repeat(5001);
  {
    const S = A;
    const st2 = await stageOf(S, "BAB_1", "PEMBIMBING_2");
    const file = pdfB64("bab 1 versi pertama");
    await refused("Pembimbing 2 reviews before any upload", S, () => review(t2, st2.id, { decisionStatus: "CONTINUE", catatanKartu: "ok" }), 409);

    await refused("upload without a file", S, () => submit(S, { fileName: "bab.pdf" }), 400);
    await refused("upload without a file name", S, () => submit(S, { fileContent: file }), 400);
    await refused("upload that is not a string", S, () => submit(S, { fileContent: { a: 1 }, fileName: "bab.pdf" }), 400);
    await refused("upload .png", S, () => submit(S, { fileContent: PNG_B64, fileName: "bab.png" }), 400, "harus berformat PDF, DOC, atau DOCX");
    await refused("upload .exe", S, () => submit(S, { fileContent: file, fileName: "bab.pdf.exe" }), 400, "harus berformat");
    await refused("upload over 10 MB", S, () => submit(S, { fileContent: overLimit, fileName: "bab.pdf" }), 400, "melebihi batas maksimum 10 MB");
    await refused("upload with a 256-char file name", S, () => submit(S, { fileContent: file, fileName: "a".repeat(252) + ".pdf" }), 400, "maksimal 255 karakter");

    await refused("another student uploads", S, () => submit(S, undefined, S.other), [403, 404]);
    await refused("the pembimbing uploads", S, () => submit(S, undefined, t2), 403);
    await refused("the Kaprodi uploads", S, () => submit(S, undefined, S.kToken), 403);
    await refused("upload without login", S, () => submit(S, undefined, null), 401);

    const two = await Promise.all([1, 2].map(() => submit(S, { fileContent: file, fileName: "bab 1.pdf", chapterGroup: "BAB_3", chapter_group: "BAB_3", stage: "PEMBIMBING_1" })));
    check("double click on upload: one 201, one 409", two.map((r) => r.status).sort().join() === "201,409", two.map((r) => [r.status, r.message]));
    const saved = two.find((r) => r.status === 201)?.data;
    check("asking for Bab 3 doesn't skip ahead: the file lands in Bab 1 Pembimbing 2", saved?.chapterGroup === "BAB_1" && saved?.stage === "PEMBIMBING_2" && (await stageList(S)).join() === "1P2:SUBMITTED", saved);
    check("one submission stored, Pembimbing 2 notified", (await stateOf(S)).konsultasi_skripsi_submission.length === 1 && (await notifCount(d2.uid, "SKRIPSI_CONSULTATION_SUBMITTED")) >= 1);
    await refused("upload while the review is waiting", S, () => submit(S), 409, "menunggu review");
  }

  section("A Bab 1: reviews (bad input, wrong person, missing signature)");
  {
    const S = A;
    const st2 = await stageOf(S, "BAB_1", "PEMBIMBING_2");
    const good = { decisionStatus: "CONTINUE", catatanKartu: "Lanjut" };
    const revisi = { decisionStatus: "NEED_REVISION", catatanKartu: "Perbaiki" };
    await refused("review without a note", S, () => review(t2, st2.id, { decisionStatus: "CONTINUE" }), 400);
    await refused("review with a blank note", S, () => review(t2, st2.id, { decisionStatus: "CONTINUE", catatanKartu: "   " }), 400);
    await refused("review without a decision", S, () => review(t2, st2.id, { catatanKartu: "ok" }), 400);
    await refused("review with an unknown decision", S, () => review(t2, st2.id, { decisionStatus: "LULUS", catatanKartu: "ok" }), 400);
    await refused("Pembimbing 2 uses Pembimbing 1's decision (ACCEPTED)", S, () => review(t2, st2.id, { decisionStatus: "ACCEPTED", catatanKartu: "ok" }), 400);
    await refused("review with a 5001-char note", S, () => review(t2, st2.id, { ...revisi, catatanKartu: longNote }), 400, "maksimal 5000 karakter");
    await refused("review with a 70000-char note", S, () => review(t2, st2.id, { ...revisi, catatanKartu: "x".repeat(70000) }), 400, "maksimal 5000 karakter");
    await refused("review with a note that is not text", S, () => review(t2, st2.id, { ...revisi, catatanKartu: { a: 1 } }), 400);
    await refused("reviewer file .png", S, () => review(t2, st2.id, { ...revisi, reviewFile: PNG_B64, reviewFileName: "coretan.png" }), 400, "harus berformat");
    await refused("reviewer file over 10 MB", S, () => review(t2, st2.id, { ...revisi, reviewFile: overLimit, reviewFileName: "coretan.pdf" }), 400, "melebihi batas maksimum 10 MB");
    await refused("reviewer file without a name", S, () => review(t2, st2.id, { ...revisi, reviewFile: pdfB64("x") }), 400);
    await refused("reviewer file that is not a string", S, () => review(t2, st2.id, { ...revisi, reviewFile: { a: 1 }, reviewFileName: "x.pdf" }), 400);
    await refused("review with an invalid stage id", S, () => review(t2, "abc", good), 400);

    await refused("Pembimbing 1 reviews Pembimbing 2's stage", S, () => review(t1, st2.id, good), [403, 404]);
    await refused("a dosen who isn't the pembimbing reviews", S, () => review(tOutsider, st2.id, good), [403, 404]);
    await refused("the Kaprodi of the prodi reviews", S, () => review(S.kToken, st2.id, good), [400, 403, 404]);
    await refused("another prodi's Kaprodi reviews", S, () => review(S.otherKaprodi, st2.id, good), [400, 403, 404]);
    await refused("the student reviews", S, () => review(S.token, st2.id, good), 403);
    await refused("the Sekretariat reviews", S, () => review(sekToken, st2.id, good), 403);
    await refused("review without login", S, () => review(null, st2.id, good), 401);

    await withBroken([["konsultasi_skripsi_stage", "pembimbing_nidn", "id = ?", [st2.id], noSig.nidn]], () =>
      refused("Pembimbing 2 without a signature continues", S, () => review(tNoSig, st2.id, good), 400, /tanda tangan/i),
    );

    // Revision round with a reviewer file, then the next upload and CONTINUE.
    expectRes("Pembimbing 2 asks for a revision with a file -> 200", await review(t2, st2.id, { decisionStatus: "NEED_REVISION", catatanKartu: "Perjelas rumusan masalah & batasan masalah pada subbab 1.2", ...reviewFile("coretan P2 bab 1") }), 200);
    check("stage NEED_REVISION, student notified, reviewer file stored", (await stageOf(S, "BAB_1", "PEMBIMBING_2")).st === "NEED_REVISION" && (await notifCount(S.uid, "SKRIPSI_CONSULTATION_NEED_REVISION")) === 1 && (await stateOf(S)).konsultasi_skripsi_review_file.length === 1);
    await refused("Pembimbing 2 reviews the same upload again", S, () => review(t2, st2.id, good), 409);
    expectRes("student uploads the revision (.docx) -> 201", await submit(S, { fileContent: pdfB64("bab 1 revisi"), fileName: "bab 1 revisi.docx" }), 201);
    const p1Before = await notifCount(d1.uid, "SKRIPSI_CONSULTATION_SUBMITTED");
    const two = await Promise.all([1, 2].map(() => review(t2, st2.id, good)));
    check("double click on CONTINUE: one 200, one 409", two.map((r) => r.status).sort().join() === "200,409", two.map((r) => [r.status, r.message]));
    check("Pembimbing 1's stage opened once, waiting for a file", (await stageList(S)).join() === "1P2:CONTINUE,1P1:WAITING_SUBMISSION", await stageList(S));

    const told = await q(`SELECT message m FROM notifications WHERE user_id = ? AND type = 'SKRIPSI_CONSULTATION_CONTINUE'`, [S.uid]);
    check("the student is told once to upload for Pembimbing 1", told.length === 1 && told[0].m === "Bab 1 Anda disetujui Pembimbing 2. Silakan unggah Bab 1 untuk Pembimbing 1.", told);
    check("Pembimbing 1 isn't notified while there is nothing to review", (await notifCount(d1.uid, "SKRIPSI_CONSULTATION_SUBMITTED")) === p1Before);

    const st1 = await stageOf(S, "BAB_1", "PEMBIMBING_1");
    await refused("Pembimbing 1 reviews before the student uploads for them", S, () => review(t1, st1.id, { decisionStatus: "ACCEPTED", catatanKartu: "ok" }), 409);
    expectRes("student uploads for Pembimbing 1 -> 201", await submit(S), 201);
    check("Pembimbing 1 is notified once by that upload", (await notifCount(d1.uid, "SKRIPSI_CONSULTATION_SUBMITTED")) === p1Before + 1);
    await refused("Pembimbing 1 uses Pembimbing 2's decision (CONTINUE)", S, () => review(t1, st1.id, good), 400);
    await refused("Pembimbing 2 reviews Pembimbing 1's stage", S, () => review(t2, st1.id, good), [403, 404]);
    await withBroken([["konsultasi_skripsi_stage", "pembimbing_nidn", "id = ?", [st1.id], noSig.nidn]], () =>
      refused("Pembimbing 1 without a signature accepts Bab 1", S, () => review(tNoSig, st1.id, { decisionStatus: "ACCEPTED", catatanKartu: "ok" }), 400, /tanda tangan/i),
    );
    expectRes("Pembimbing 1 asks for a revision with a .docx file -> 200", await review(t1, st1.id, { decisionStatus: "NEED_REVISION", catatanKartu: "Tambahkan manfaat penelitian bagi program studi", ...reviewFile("coretan P1 bab 1", "catatan P1.docx") }), 200);
    expectRes("student uploads the revision for Pembimbing 1 -> 201", await submit(S), 201);
    expectRes("Pembimbing 1 accepts Bab 1 -> 200", await review(t1, st1.id, { decisionStatus: "ACCEPTED", catatanKartu: "Bab 1 disetujui" }), 200);
    check("Bab 2 opened for Pembimbing 2 only", (await stageList(S)).join() === "1P2:CONTINUE,1P1:ACCEPTED,2P2:WAITING_SUBMISSION", await stageList(S));
    await refused("Pembimbing 1 reviews the finished Bab 1 again", S, () => review(t1, st1.id, { decisionStatus: "NEED_REVISION", catatanKartu: "ulang" }), 409);
  }

  // ---------- 5: reading ----------
  async function checkReads(S, { final }) {
    const sub = await one(`SELECT id, file_content c FROM konsultasi_skripsi_submission WHERE konsultasi_skripsi_stage_id = ? ORDER BY id LIMIT 1`, [(await stageOf(S, "BAB_1", "PEMBIMBING_2")).id]);
    const rf = await one(`SELECT konsultasi_skripsi_review_id id, file_content c FROM konsultasi_skripsi_review_file WHERE konsultasi_skripsi_review_id IN ${REVIEWS} ORDER BY id LIMIT 1`, [S.skripsiId]);
    const files = {
      "file bab": [`/skripsi-consultations/submissions/${sub.id}/file`, (r) => r.data?.file_content === sub.c],
      "file review": [`/skripsi-consultations/reviews/${rf.id}/file`, (r) => r.data?.file_content === rf.c],
      "kartu preview": [`${S.base}/kartu/preview-docx`, (r) => isPdf(r.buf)],
      ...(final && { kartu: [`${S.base}/kartu/final`, (r) => isPdf(r.buf)] }),
    };
    const allowed = { student: S.token, "Pembimbing 1": t1, "Pembimbing 2": t2, "Kaprodi of the prodi": S.kToken };
    const denied = { "another student": S.other, "a dosen who isn't the pembimbing": tOutsider, "another prodi's Kaprodi": S.otherKaprodi, Sekretariat: sekToken };
    for (const [file, [url, isRight]] of Object.entries(files)) {
      for (const [who, token] of Object.entries(allowed)) {
        const res = await api("GET", url, token);
        check(`${S.key} ${file}: ${who} gets the right file`, res.status === 200 && isRight(res), { status: res.status, message: res.message });
      }
      for (const [who, token] of Object.entries(denied)) {
        const res = await api("GET", url, token);
        expectRes(`${S.key} ${file}: ${who} -> 403`, res, 403);
        check(`${S.key} ${file}: no content for ${who}`, !res.data && !isPdf(res.buf));
      }
      expectRes(`${S.key} ${file}: no login -> 401`, await api("GET", url, null), 401);
    }

    const stageUrl = `/lecturer/skripsi-consultations/${(await stageOf(S, "BAB_1", "PEMBIMBING_2")).id}`;
    const kaprodiUrl = `/kaprodi/skripsi-consultations/${S.skripsiId}`;
    for (const [who, url, token] of [["student", S.base, S.token], ["Pembimbing 1", stageUrl, t1], ["Pembimbing 2", stageUrl, t2], ["Kaprodi", kaprodiUrl, S.kToken]]) {
      const res = await api("GET", url, token);
      check(`${S.key} detail: ${who} reads it, without file or signature content`, res.status === 200 && !/JVBERi0|data:image|iVBORw0KGgo|dsnTtd|"file_content"/.test(res.buf.toString()), { status: res.status });
    }
    for (const [who, url, token] of [["another student", S.base, S.other], ["a dosen on the student page", S.base, t1], ["a dosen who isn't the pembimbing", stageUrl, tOutsider], ["another prodi's Kaprodi", kaprodiUrl, S.otherKaprodi], ["a student on the Kaprodi page", kaprodiUrl, S.token]]) {
      const res = await api("GET", url, token);
      expectRes(`${S.key} detail: ${who} -> 403/404`, res, [403, 404]);
    }
    const lists = async (url, token) => ((await api("GET", url, token)).data ?? []).some((row) => Number(row.skripsi_id) === Number(S.skripsiId));
    check(
      `${S.key} lists: shown to both pembimbing and the Kaprodi, not to other dosen or Kaprodi`,
      (await lists("/lecturer/skripsi-consultations", t1)) && (await lists("/lecturer/skripsi-consultations", t2)) && (await lists("/kaprodi/skripsi-consultations", S.kToken)) &&
        !(await lists("/lecturer/skripsi-consultations", tOutsider)) && !(await lists("/kaprodi/skripsi-consultations", S.otherKaprodi)),
    );
  }
  section("A: reading during the konsultasi");
  expectRes("no final kartu yet -> 404", await api("GET", `${A.base}/kartu/final`, A.token), 404);
  await checkReads(A, { final: false });
  savePdf(A.label, "Preview setelah Bab 1.pdf", (await api("GET", `${A.base}/kartu/preview-docx`, A.token)).buf);

  // ---------- to the final acceptance ----------
  const longText = "Pembahasan hasil pengujian perlu diperluas. " + "Jelaskan setiap skenario uji, data yang digunakan, hasil yang diharapkan, hasil yang diperoleh, serta alasan bila keduanya berbeda. ".repeat(5).trim();
  section("A: Bab 2 to Bab 5");
  await passStage(A, "BAB_2", "PEMBIMBING_2", ["Tambahkan minimal 10 jurnal lima tahun terakhir", "Perbaiki format sitasi sesuai pedoman"]);
  await passStage(A, "BAB_2", "PEMBIMBING_1", ["Lengkapi teori UML <use case> & activity diagram"]);
  await passStage(A, "BAB_3", "PEMBIMBING_2", ["Gambarkan alur sistem yang sedang berjalan"]);
  await passStage(A, "BAB_3", "PEMBIMBING_1", ["Jelaskan alasan memilih metode Agile", "Diagram kelas belum konsisten dengan basis data"]);
  await passStage(A, "BAB_4", "PEMBIMBING_2", [longText]);
  await passStage(A, "BAB_4", "PEMBIMBING_1", ["Tampilkan hasil pengujian black box dalam tabel"]);
  await passStage(A, "BAB_5", "PEMBIMBING_2", ["Kesimpulan harus menjawab rumusan masalah"]);
  const finalA = await passStage(A, "BAB_5", "PEMBIMBING_1", ["Saran terlalu umum"], { hold: true });
  check("A: nothing finished before the last acceptance", Number((await kartuOf(A)).is_completed) === 0 && !(await kartuOf(A)).file_content && (await stateOf(A)).pengajuan_sidang.length === 0);

  section("B: Bab 1 to Bab 3");
  {
    const st = await stageOf(B, "BAB_1", "PEMBIMBING_2");
    expectRes("B uploads Bab 1 -> 201", await submit(B), 201);
    expectRes("Pembimbing 2 asks for a revision with a file -> 200", await review(t2, st.id, { decisionStatus: "NEED_REVISION", catatanKartu: "Fokuskan latar belakang pada UMKM kuliner di Pontianak", ...reviewFile("coretan P2 BD") }), 200);
    expectRes("B uploads the revision -> 201", await submit(B), 201);
    expectRes("Pembimbing 2 continues -> 200", await review(t2, st.id, { decisionStatus: "CONTINUE", catatanKartu: "Bab 1 sudah baik, disetujui" }), 200);
  }
  await passStage(B, "BAB_1", "PEMBIMBING_1");
  await passStage(B, "BAB_2", "PEMBIMBING_2");
  await passStage(B, "BAB_2", "PEMBIMBING_1", ["Tambahkan teori keputusan pembelian"]);
  await passStage(B, "BAB_3", "PEMBIMBING_2", ["Jelaskan teknik pengambilan sampel"]);
  const finalB = await passStage(B, "BAB_3", "PEMBIMBING_1", [], { hold: true });

  // The run takes minutes; spread the dates like a real konsultasi so a wrong date on the kartu shows.
  async function spreadDates(S) {
    await q(`UPDATE pengajuan_sk_penelitian SET verified_at = DATE_SUB(verified_at, INTERVAL 90 DAY), completed_at = DATE_SUB(completed_at, INTERVAL 90 DAY) WHERE id = ?`, [S.sk.id]);
    const rows = (await stateOf(S)).konsultasi_skripsi_review;
    for (const [i, r] of rows.entries()) await q(`UPDATE konsultasi_skripsi_review SET reviewed_at = DATE_SUB(reviewed_at, INTERVAL ? DAY) WHERE id = ?`, [(rows.length - i) * 3, r.id]);
  }
  await spreadDates(A);
  await spreadDates(B);

  // ---------- 3: missing data at the final acceptance ----------
  async function missingData(S, st) {
    section(`${S.key} (${S.label}): missing data at the last acceptance`);
    const accept = (token = t1) => review(token, st.id, { decisionStatus: "ACCEPTED", catatanKartu: "Disetujui" });
    const kartuId = (await kartuOf(S)).id;
    const pembimbing = (n, nidn) => [
      ["skripsi", `pembimbing${n}_nidn`, "id = ?", [S.skripsiId], nidn],
      ["konsultasi_skripsi_stage", "pembimbing_nidn", "kartu_konsultasi_skripsi_id = ? AND stage = ?", [kartuId, `PEMBIMBING_${n}`], nidn],
    ];
    const kaprodi = (value) => ["program_studi", "kaprodi_staff_usr_id", "id = ?", [S.prodi], value];
    const cases = [
      ["Pembimbing 1's signature", pembimbing(1, noSig.nidn), /tanda tangan/i, tNoSig],
      ["Pembimbing 2's signature", pembimbing(2, noSig.nidn), /tanda tangan.*Pembimbing 2 \(/],
      ["the Kaprodi's signature", [kaprodi(NO_SIG_STAFF)], /tanda tangan.*Kaprodi \(E2E Staf Tanpa TTD\)/],
      ["Pembimbing 2's and the Kaprodi's signature", [...pembimbing(2, noSig.nidn), kaprodi(NO_SIG_STAFF)], /Pembimbing 2 \(.*Kaprodi \(E2E Staf Tanpa TTD\)/],
      ["a Kaprodi (none assigned)", [kaprodi(null)], /Kaprodi/],
    ];
    for (const [what, breaks, message, token] of cases) {
      await withBroken(breaks, () => refused(`${S.key} without ${what}`, S, () => accept(token), 400, message));
    }
    // Everything printed on the kartu must be there (CLAUDE.md, assertDocumentFields, decided 2026-12-10).
    const staffId = (await one(`SELECT kaprodi_staff_usr_id v FROM program_studi WHERE id = ?`, [S.prodi])).v;
    const fields = [
      ["SK number", ["pengajuan_sk_penelitian", "nomor_surat", "id = ?", [S.sk.id], null]],
      ["SK date (Tanggal Mulai Menulis)", ["pengajuan_sk_penelitian", "verified_at", "id = ?", [S.sk.id], null]],
      ["student name", ["mahasiswa", "nama", "npm = ?", [S.npm], ""]],
      ["program studi name", ["program_studi", "nama", "id = ?", [S.prodi], ""]],
      ["Pembimbing 2 name", ["dosen", "nama", "nidn = ?", [d2.nidn], ""]],
      ["Kaprodi name", ["staf", "nama", "usr_id = ?", [staffId], ""]],
    ];
    for (const [what, b] of fields) await withBroken([b], () => refused(`${S.key} with an empty ${what}`, S, () => accept(), 400, /kosong|belum dapat dibuat/i));
  }
  await missingData(A, finalA);
  await missingData(B, finalB);

  // The one allowed blank: an ex-Seminar student may finish Bab 5 before Sekretariat issues the SK
  // Penulisan Skripsi, and the kartu then has no SK number or date yet (decided 2026-12-04).
  section("A: SK Penulisan Skripsi of an ex-Seminar student not issued yet");
  {
    const before = await stateOf(A);
    // A has no Seminar sidang to point at, and nothing here reads it.
    const conn = await pool.getConnection();
    await conn.query("SET FOREIGN_KEY_CHECKS = 0");
    await conn.query(`INSERT INTO pengajuan_sk_skripsi_lanjutan (skripsi_id, seminar_sidang_id, status, judul_seminar, judul_skripsi) VALUES (?, 0, 'WAITING_SEKRETARIAT', ?, ?)`, [A.skripsiId, A.judul, A.judul]);
    await conn.query("SET FOREIGN_KEY_CHECKS = 1");
    conn.release();
    const res = await review(t1, finalA.id, { decisionStatus: "ACCEPTED", catatanKartu: "Disetujui" });
    expectRes("the last acceptance still goes through -> 200", res, 200);
    const text = pdfText(Buffer.from((await kartuOf(A)).file_content ?? "", "base64"));
    if (text) check("the kartu doesn't print the Proposal SK number instead", !text.includes("Skep-"), text.slice(0, 300));
    await q(`DELETE FROM pengajuan_sk_skripsi_lanjutan WHERE skripsi_id = ?`, [A.skripsiId]);
    await rewind(A, before);
  }

  section("A: a crash halfway the last acceptance");
  {
    await q(`CREATE TRIGGER e2e_crash BEFORE INSERT ON pengajuan_sidang_files FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'e2e crash'`);
    try {
      const before = await stateOf(A);
      const res = await review(t1, finalA.id, { decisionStatus: "ACCEPTED", catatanKartu: "Disetujui" }, { expect500: true });
      check("the user gets the generic Indonesian 500 with its code", res.status === 500 && res.message === `${GENERIC_500} (Kode: ${res.errorCode})`, res.message);
      const changed = changedTables(before, await stateOf(A));
      check("everything rolled back: no review, kartu, draft or notification", changed.length === 0, { changed });
    } finally {
      await q(`DROP TRIGGER e2e_crash`);
    }
  }

  // ---------- 2+7: the last acceptance, double-clicked ----------
  async function finish(S, st) {
    section(`${S.key} (${S.label}): last acceptance, double click`);
    const before = await stateOf(S);
    const type = S.seminar ? "SKRIPSI_CONSULTATION_SEMINAR_COMPLETED" : "SKRIPSI_CONSULTATION_COMPLETED";
    const two = await Promise.all([1, 2].map(() => review(t1, st.id, { decisionStatus: "ACCEPTED", catatanKartu: `Bab ${S.seminar ? 3 : 5} disetujui` })));
    check("one 200, one 409", two.map((r) => r.status).sort().join() === "200,409", two.map((r) => [r.status, r.message]));
    const after = await stateOf(S);
    check("one new review, student notified once", after.konsultasi_skripsi_review.length === before.konsultasi_skripsi_review.length + 1 && (await notifCount(S.uid, type)) === 1);

    const [kartu] = after.kartu_konsultasi_skripsi;
    const [ps] = after.pengajuan_sidang;
    const pdf = Buffer.from(kartu.file_content ?? "", "base64");
    check("one kartu, and its file is a PDF", after.kartu_konsultasi_skripsi.length === 1 && isPdf(pdf) && kartu.mime_type === "application/pdf" && kartu.file_name === `${S.npm} - ${S.nama} - Kartu Penulisan Skripsi.pdf`, kartu.file_name);
    check("one Pengajuan Sidang draft and one Kaprodi draft", after.pengajuan_sidang.length === 1 && after.pengajuan_sidang_kaprodi.length === 1 && ps.status === "DRAFT" && after.pengajuan_sidang_kaprodi[0].status === "DRAFT" && Number(ps.ujian_ke) === 1, after.pengajuan_sidang);
    const wantFiles = ["KARTU_KONSULTASI_SKRIPSI", "SK_PENUNJUKAN_PEMBIMBING", ...(S.seminar ? [] : ["SURAT_PERNYATAAN_PENYELESAIAN"])];
    check("the draft has the system files once, with this kartu", after.pengajuan_sidang_files.map((f) => f.file_type).sort().join() === wantFiles.join() && after.pengajuan_sidang_files.find((f) => f.file_type === "KARTU_KONSULTASI_SKRIPSI")?.file_content === kartu.file_content, after.pengajuan_sidang_files.map((f) => f.file_type));

    const own = (await api("GET", S.base, S.token)).data;
    if (S.seminar) {
      check("B: draft is a Seminar draft, without a period while no Seminar window is open", ps.jenis === "SEMINAR_BISNIS_DIGITAL" && ps.sidang_submission_period_id === null, ps);
      check("B: skripsi still IN_PROGRESS, kartu not completed", after.skripsi[0].status === "IN_PROGRESS" && Number(kartu.is_completed) === 0 && kartu.completed_at === null);
      check("B: no Bab 4 stage", after.konsultasi_skripsi_stage.length === 6 && !after.konsultasi_skripsi_stage.some((s) => s.chapter_group === "BAB_4"), await stageList(S));
      check("B: the student page says paused for the Seminar", own?.pausedForSeminar === true && own?.isCompleted === false && own?.jenis === "SEMINAR_BISNIS_DIGITAL" && Number(own?.kartu?.has_kartu_file) === 1);
      await refused("B uploads Bab 4 before the Seminar", S, () => submit(S), 409, /seminar proposal/i);
    } else {
      check("A: draft is a Skripsi draft in the open period", ps.jenis === "SKRIPSI" && Number(ps.sidang_submission_period_id) === Number(openSidangPeriod), ps);
      check("A: skripsi COMPLETED, kartu completed", after.skripsi[0].status === "COMPLETED" && !!after.skripsi[0].completed_at && Number(kartu.is_completed) === 1 && !!kartu.completed_at);
      check("A: the student page says completed", own?.isCompleted === true && own?.pausedForSeminar === false);
      await refused("A uploads after it is finished", S, () => submit(S), 409);
    }
    await refused(`${S.key}: Pembimbing 1 reviews the last bab again`, S, () => review(t1, st.id, { decisionStatus: "NEED_REVISION", catatanKartu: "ulang" }), 409);
    await refused(`${S.key}: start again after it is finished`, S, () => api("POST", `${S.base}/init`, S.token), 409);

    section(`${S.key} (${S.label}): the kartu PDF`);
    const kaprodiNama = (await one(`SELECT nama FROM staf WHERE usr_id = (SELECT kaprodi_staff_usr_id FROM program_studi WHERE id = ?)`, [S.prodi])).nama;
    const sk = await one(`SELECT nomor_surat n, verified_at v FROM pengajuan_sk_penelitian WHERE id = ?`, [S.sk.id]);
    const text = checkPdfText("the kartu prints every name, number and date", pdf, {
      nama: S.nama,
      npm: S.npm,
      judul: S.judul,
      prodi: (await one(`SELECT nama FROM program_studi WHERE id = ?`, [S.prodi])).nama,
      pembimbing1: d1.nama,
      pembimbing2: d2.nama,
      kaprodi: kaprodiNama,
      nomorSk: sk.n,
      firstReview: tanggal(after.konsultasi_skripsi_review[0].reviewed_at),
      ...Object.fromEntries(after.konsultasi_skripsi_review.map((r) => [`catatan ${r.id}`, r.catatan_kartu])),
    });
    if (text) {
      // The labels and values come out of the PDF in separate runs, so only the dates themselves are compared.
      const headerDates = text.split("CATATANKONSULTASI")[0].match(/\d{2}[A-Z][a-z]+\d{4}/g) ?? [];
      const wantDates = [sk.v, Date.now()].map((d) => squash(tanggal(d)));
      check(S.seminar ? "header dates: SK date, then today as Selesai Proposal; Selesai Skripsi blank" : "header dates: SK date as Mulai, today as Selesai", headerDates.join() === wantDates.join() && text.includes("TanggalSelesaiMenulisProposal") === S.seminar, { headerDates, wantDates });
      check("one kartu row per review", (text.match(/Bab\d-Pembimbing[12]-/g) ?? []).length === after.konsultasi_skripsi_review.length, { reviews: after.konsultasi_skripsi_review.length });
    }
    const pages = pageCount(pdf);
    check(S.seminar ? "B: short kartu fits on one page" : "A: long kartu runs onto a second page", S.seminar ? pages === 1 : pages >= 2, { pages, reviews: after.konsultasi_skripsi_review.length });
    savePdf(S.label, kartu.file_name, pdf);
  }
  await finish(A, finalA);
  await finish(B, finalB);

  section("A and B: reading after the konsultasi");
  await checkReads(A, { final: true });
  await checkReads(B, { final: true });

  // ---------- 8: Akhiri skripsi ----------
  section("C: special characters on the kartu");
  {
    const st = await stageOf(C, "BAB_1", "PEMBIMBING_2");
    expectRes("upload of exactly 10 MB -> 201", await submit(C, { fileContent: overLimit.slice(0, -4) + "YQ==", fileName: "bab.pdf" }), 201);
    const note = `Tulis simbol mata uang sebagai "US$", rumus sebagai $$x$$ dan istilah <i>asing</i> dengan benar`;
    expectRes("review with special characters -> 200", await review(t2, st.id, { decisionStatus: "NEED_REVISION", catatanKartu: note }), 200);
    const res = await api("GET", `${C.base}/kartu/preview-docx`, C.token);
    checkPdfText("the note is printed exactly as written", res.buf, { note });
    savePdf(C.label, "Preview karakter khusus.pdf", res.buf);
    await withBroken([["konsultasi_skripsi_stage", "pembimbing_nidn", "id = ?", [st.id], noSig.nidn]], async () =>
      expectRes("preview with a missing paraf -> 400", await api("GET", `${C.base}/kartu/preview-docx`, C.token), 400, /tanda tangan.*Paraf 1 \(Bab 1 - Pembimbing 2\)/),
    );
  }
  section("C: Kaprodi ends the skripsi");
  {
    const S = C;
    const ended = "telah diakhiri oleh Kaprodi";
    const st = await stageOf(S, "BAB_1", "PEMBIMBING_2");
    expectRes("C uploads the revision -> 201", await submit(S), 201);
    expectRes("Kaprodi ends it -> 201", await api("POST", `/outlines/${S.outlineId}/akhiri`, S.kToken, { alasan: "DIBATALKAN", catatan: "Mahasiswa ingin mengganti topik" }), 201);
    await refused("review after it was ended (revision)", S, () => review(t2, st.id, { decisionStatus: "NEED_REVISION", catatanKartu: "x" }), 409, ended);
    await refused("review after it was ended (continue)", S, () => review(t2, st.id, { decisionStatus: "CONTINUE", catatanKartu: "x" }), 409, ended);
    await refused("upload after it was ended (review waiting)", S, () => submit(S), 409, ended);
    await withBroken([["konsultasi_skripsi_stage", "current_status", "id = ?", [st.id], "NEED_REVISION"]], () =>
      refused("upload after it was ended (waiting for a file)", S, () => submit(S), 409, ended),
    );
    await refused("start after it was ended", S, () => api("POST", `${S.base}/init`, S.token), 409, ended);
    expectRes("the student can still read it -> 200", await api("GET", S.base, S.token), 200);
  }

  section("C: ended while a file waits for review (reads)");
  {
    const stC = await stageOf(C, "BAB_1", "PEMBIMBING_2");
    check("the file still waits for Pembimbing 2 (SUBMITTED)", stC.st === "SUBMITTED", stC);
    const list = (await api("GET", "/lecturer/skripsi-consultations", t2)).data ?? [];
    const rowC = list.find((x) => x.npm === C.npm);
    check("pembimbing list keeps the row, marked ended and not reviewable", !!rowC && rowC.can_review === false && !!rowC.diakhiri_at && rowC.diakhiri_alasan === "DIBATALKAN", rowC);
    const rowA = list.find((x) => x.npm === A.npm);
    check("an active attempt has no diakhiri_at", !!rowA && rowA.diakhiri_at === null, rowA);
    const pending = (await api("GET", "/lecturer/pending-actions", t2)).data;
    check("the pending badge does not count the ended attempt", Number(pending.skripsiConsultation) === list.filter((x) => x.can_review && x.active_status === "SUBMITTED").length, { badge: pending.skripsiConsultation });
    const det = (await api("GET", `/lecturer/skripsi-consultations/${stC.id}`, t2)).data;
    check("lecturer stage detail: kartu.isEnded true", det?.kartu?.isEnded === true, det?.kartu);
    check("student detail: isEnded true", (await api("GET", C.base, C.token)).data?.isEnded === true);
    check("a non-ended student has isEnded false", (await api("GET", A.base, A.token)).data?.isEnded === false);
    const stA = await stageOf(A, "BAB_5", "PEMBIMBING_1");
    check("lecturer stage detail of an active attempt: kartu.isEnded false", (await api("GET", `/lecturer/skripsi-consultations/${stA.id}`, t1)).data?.kartu?.isEnded === false);
  }

  section("Kaprodi list: summary over every page");
  {
    const prodiIds = (await q(`SELECT id FROM program_studi WHERE kaprodi_staff_usr_id = (SELECT staff_usr_id FROM users WHERE id = ?)`, [kaprodiInf])).map((r) => r.id);
    const kartuWhere = `FROM kartu_konsultasi_skripsi k JOIN skripsi sk ON sk.id = k.skripsi_id WHERE sk.program_studi_id IN (?)`;
    const endedWhere = `EXISTS (SELECT 1 FROM pengakhiran_skripsi pk WHERE pk.outline_id = sk.outline_id)`;
    const expected = {
      total: await count(`SELECT COUNT(*) n ${kartuWhere}`, [prodiIds]),
      sedangBerjalan: await count(`SELECT COUNT(*) n ${kartuWhere} AND k.is_completed = 0 AND NOT ${endedWhere}`, [prodiIds]),
      selesai: await count(`SELECT COUNT(*) n ${kartuWhere} AND k.is_completed = 1`, [prodiIds]),
    };
    const get = (qs) => api("GET", `/kaprodi/skripsi-consultations${qs}`, C.kToken);
    const plain = await get("");
    check("summary equals direct DB counts", JSON.stringify(plain.body?.summary) === JSON.stringify(expected) && expected.total >= 3, { summary: plain.body?.summary, expected });
    for (const qs of ["?status=SUBMITTED", "?status=NEED_REVISION", "?stage=PEMBIMBING_2", "?stage=PEMBIMBING_1&status=WAITING_SUBMISSION", "?page=1&limit=1", "?page=2&limit=1", "?limit=2&status=ACCEPTED"]) {
      const r = await get(qs);
      check(`summary unchanged by ${qs}`, r.status === 200 && JSON.stringify(r.body?.summary) === JSON.stringify(expected), { status: r.status, summary: r.body?.summary });
    }
    const paged = await get("?page=1&limit=1");
    check("page=1&limit=1 returns one row and the real total", paged.data?.length === 1 && paged.body?.pagination?.totalItems === expected.total, paged.body?.pagination);
    const waiting = await get("?status=SUBMITTED");
    check("a waiting-status filter leaves the ended attempt out of data", waiting.status === 200 && !waiting.data.some((x) => x.npm === C.npm) && waiting.data.every((x) => !x.diakhiri_at), waiting.data?.map((x) => x.npm));
    const all = await get("");
    check("the unfiltered list keeps the ended attempt, marked", all.data?.some((x) => x.npm === C.npm && !!x.diakhiri_at), all.data?.map((x) => x.npm));
    const none = await get("?q=zzz-no-such-student");
    check("an empty result still carries a zero summary", none.status === 200 && none.data?.length === 0 && JSON.stringify(none.body?.summary) === JSON.stringify({ total: 0, sedangBerjalan: 0, selesai: 0 }), none.body);
  }

  // ---------- several people at once ----------
  // startServer gives the backend 3 connections, so 6 requests are enough to find a handler that holds one
  // while asking for another (with the default of 10 they would not be). Last, because such a handler freezes
  // the whole server.
  section("several requests at the same moment (connection pool of 3)");
  for (const [what, act] of [
    ["6 uploads", () => submit(A, undefined, A.token, { timeout: 20000 })],
    ["6 starts", () => api("POST", `${A.base}/init`, A.token, undefined, { timeout: 20000 })],
    ["6 reviews", () => review(t1, finalA.id, { decisionStatus: "ACCEPTED", catatanKartu: "ok" }, { timeout: 20000 })],
  ]) {
    const res = await Promise.all(Array.from({ length: 6 }, act));
    check(`${what}: all answered 409 within 20 s`, res.every((r) => r.status === 409), res.map((r) => r.status || r.message));
    const after = await api("GET", "/skripsi/me", B.token, undefined, { timeout: 10000 });
    check(`${what}: another student can still use the app afterwards`, after.status === 200, after.status || after.message);
    if (after.status !== 200) await restartServer();
  }
}
