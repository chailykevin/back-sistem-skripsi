const db = require("../db");
const { toIsoDate } = require("../utils/dates");
const {
  resolveActiveKonsultasiOutlineStage,
  resolveActiveKonsultasiSkripsiStage,
} = require("../utils/workflowStage");
const { dosenSignatureExists } = require("../utils/signature");
const { getOpenPeriod } = require("./outlineSubmissionPeriod.service");
const { notEnded, notEndedSkripsi } = require("./akhiriSkripsi.service");
const {
  loadPipelineData,
  resolveOutlinePosition,
  jalurOf,
  startOfDay,
  DAY_MS,
} = require("./kaprodiDashboard.service");

const SEMINAR = "SEMINAR_BISNIS_DIGITAL";
const ROLE_ORDER = ["PEMBIMBING_1", "PEMBIMBING_2", "PENGUJI_1", "PENGUJI_2"];
const ROLE_LABELS = {
  PEMBIMBING_1: "Pembimbing 1",
  PEMBIMBING_2: "Pembimbing 2",
  PENGUJI_1: "Penguji 1",
  PENGUJI_2: "Penguji 2",
};

function roleLabel(role, jenis) {
  return jenis === SEMINAR && role === "PENGUJI_1" ? "Penguji" : ROLE_LABELS[role];
}

function daysSince(value, now) {
  if (!value) return null;
  return Math.max(0, Math.floor((new Date(now).getTime() - new Date(value).getTime()) / DAY_MS));
}

function calendarDaysSince(value, today) {
  if (!value) return null;
  return Math.max(0, Math.round((today.getTime() - startOfDay(value).getTime()) / DAY_MS));
}

function byWaitingSince(a, b) {
  const ta = a.waitingSince ? new Date(a.waitingSince).getTime() : Infinity;
  const tb = b.waitingSince ? new Date(b.waitingSince).getTime() : Infinity;
  return ta - tb || a.key.localeCompare(b.key);
}

function emptyWork(now) {
  return {
    now,
    tasks: [],
    sidang: [],
    pending: {
      outlineConsultation: 0,
      skripsiConsultation: 0,
      sidang: 0,
      revisiPascaSidang: 0,
      pengumpulanBerkasFinal: 0,
      total: 0,
    },
  };
}

function buildTask(fields) {
  const { kind, id, waitingSince, submissionNo, ...rest } = fields;
  return {
    key: `${kind}-${id}`,
    kind,
    ...rest,
    note: submissionNo > 1 ? `Pengajuan ke-${submissionNo}` : null,
    waitingSince: waitingSince ?? null,
  };
}

function buildSidangItem(row, nidn, partRows, now, today) {
  const roles = ROLE_ORDER.filter((role) => {
    const roleNidn = {
      PEMBIMBING_1: row.pembimbing1_nidn,
      PEMBIMBING_2: row.pembimbing2_nidn,
      PENGUJI_1: row.penguji1_nidn,
      PENGUJI_2: row.penguji2_nidn,
    }[role];
    return roleNidn != null && roleNidn === nidn;
  });
  const isPembimbing = roles.some((r) => r.startsWith("PEMBIMBING"));
  const seminar = row.jenis === SEMINAR;

  const tanggalDate = row.tanggal_sidang ? startOfDay(row.tanggal_sidang) : null;
  const inDays = tanggalDate ? Math.round((tanggalDate.getTime() - today.getTime()) / DAY_MS) : null;
  const waktu = row.waktu_sidang ? String(row.waktu_sidang).slice(0, 5) : null;

  const penilaian = partRows.filter((p) => p.k === "P");
  const notulen = partRows.filter((p) => p.k === "N");
  const hasilSubmitted = partRows.some((p) => p.k === "H" && p.submitted_at);

  let active;
  let action = null;
  let info = null;
  let tab = null;
  if (row.status === "SCHEDULED") {
    active = inDays == null || inDays <= 0;
    if (active) {
      if (isPembimbing) action = seminar ? "Mulai seminar" : "Mulai sidang";
      else info = "Menunggu pembimbing memulai";
    }
  } else {
    active = true;
    const ownPenilaianMissing = penilaian.some((p) => roles.includes(p.role) && !p.submitted_at);
    const ownNotulenMissing = notulen.some((n) => roles.includes(n.role) && !n.submitted_at);
    const anyMissing = [...penilaian, ...notulen].some((p) => !p.submitted_at);
    if (ownPenilaianMissing && ownNotulenMissing) {
      action = "Isi penilaian dan notulen";
      tab = "penilaian";
    } else if (ownPenilaianMissing) {
      action = "Isi penilaian";
      tab = "penilaian";
    } else if (ownNotulenMissing) {
      action = "Isi notulen";
      tab = "notulen";
    } else if (anyMissing) info = "Menunggu penilaian dan notulen peserta lain";
    else if (!hasilSubmitted) {
      if (isPembimbing) {
        action = "Isi hasil penilaian akhir";
        tab = "hasil";
      }
      else info = "Menunggu hasil penilaian akhir dari pembimbing";
    }
  }

  return {
    sidangId: row.sidang_id,
    skripsiId: row.skripsi_id,
    jenis: row.jenis,
    npm: row.npm,
    nama: row.nama ?? row.npm,
    roleLabel: roles.map((r) => roleLabel(r, row.jenis)).join(" & "),
    status: row.status,
    tanggal: tanggalDate ? toIsoDate(tanggalDate) : null,
    inDays,
    waktu,
    tempat: row.tempat_sidang ?? null,
    active,
    action,
    info,
    href: `/pembimbing/sidang/${row.skripsi_id}?jenis=${row.jenis}${tab ? `&tab=${tab}` : ""}`,
  };
}

function compareDateWaktu(a, b, dateDir) {
  const da = a.tanggal ?? "9999-99-99";
  const db_ = b.tanggal ?? "9999-99-99";
  if (da !== db_) {
    if (a.tanggal == null) return 1;
    if (b.tanggal == null) return -1;
    return (da < db_ ? -1 : 1) * dateDir;
  }
  const wa = a.waktu ?? "99:99";
  const wb = b.waktu ?? "99:99";
  if (wa !== wb) return wa < wb ? -1 : 1;
  return a.sidangId - b.sidangId;
}

function sidangGroup(s) {
  if (s.inDays === 0) return s.status === "ONGOING" ? 0 : 1;
  return s.active ? 2 : 3;
}

function bySchedule(a, b) {
  const ga = sidangGroup(a);
  const gb = sidangGroup(b);
  if (ga !== gb) return ga - gb;
  if (ga === 2 && a.status !== b.status) return a.status === "ONGOING" ? -1 : 1;
  return compareDateWaktu(a, b, ga === 2 ? -1 : 1);
}

// The caller's non-sidang tasks and sidang rows. Light enough to be polled by every lecturer page:
// a fixed handful of queries, no file content, no student pipeline.
async function getLecturerWork(nidn) {
  const [[{ now }]] = await db.query("SELECT NOW() AS now");
  if (!nidn) return emptyWork(now);
  const today = startOfDay(now);

  const [
    [outlineRows],
    [skripsiRows],
    [revisiRows],
    [berkasRows],
    [sidangRows],
  ] = await Promise.all([
    db.query(
      `SELECT s.id, s.stage, o.npm, m.nama,
              (SELECT MAX(sub.submitted_at) FROM konsultasi_outline_submission sub
                WHERE sub.konsultasi_outline_stage_id = s.id) AS waiting_since,
              (SELECT MAX(sub.submission_no) FROM konsultasi_outline_submission sub
                WHERE sub.konsultasi_outline_stage_id = s.id) AS submission_no
       FROM konsultasi_outline_stage s
       JOIN kartu_konsultasi_outline k ON k.id = s.kartu_konsultasi_outline_id
       JOIN outline o ON o.id = k.outline_id
       LEFT JOIN mahasiswa m ON m.npm = o.npm
       WHERE s.pembimbing_nidn = ? AND s.current_status = 'SUBMITTED' AND ${notEnded("o")}`,
      [nidn],
    ),
    db.query(
      `SELECT s.id, s.stage, s.chapter_group, sk.npm, m.nama,
              (SELECT MAX(sub.submitted_at) FROM konsultasi_skripsi_submission sub
                WHERE sub.konsultasi_skripsi_stage_id = s.id) AS waiting_since,
              (SELECT MAX(sub.submission_no) FROM konsultasi_skripsi_submission sub
                WHERE sub.konsultasi_skripsi_stage_id = s.id) AS submission_no
       FROM konsultasi_skripsi_stage s
       JOIN kartu_konsultasi_skripsi k ON k.id = s.kartu_konsultasi_skripsi_id
       JOIN skripsi sk ON sk.id = k.skripsi_id
       LEFT JOIN mahasiswa m ON m.npm = sk.npm
       WHERE s.pembimbing_nidn = ? AND s.current_status = 'SUBMITTED' AND ${notEndedSkripsi("sk")}`,
      [nidn],
    ),
    db.query(
      // the stage's signer is whoever holds that role's NIDN; st.user_id can be NULL
      `SELECT st.id, st.signer_role, si.id AS sidang_id, si.skripsi_id, si.jenis, sk.npm, m.nama,
              (SELECT MAX(sub.submitted_at) FROM revisi_pasca_sidang_submissions sub
                WHERE sub.stage_id = st.id) AS waiting_since,
              (SELECT MAX(sub.submission_no) FROM revisi_pasca_sidang_submissions sub
                WHERE sub.stage_id = st.id) AS submission_no
       FROM revisi_pasca_sidang_stages st
       JOIN revisi_pasca_sidang rps ON rps.id = st.revisi_id
       JOIN sidang si ON si.id = rps.sidang_id
       JOIN skripsi sk ON sk.id = si.skripsi_id
       LEFT JOIN mahasiswa m ON m.npm = sk.npm
       LEFT JOIN pengajuan_sidang_kaprodi psk ON psk.pengajuan_sidang_id = si.pengajuan_sidang_id
       WHERE st.current_status = 'SUBMITTED'
         AND ${notEndedSkripsi("sk")}
         AND CASE st.signer_role
               WHEN 'PENGUJI_2' THEN psk.penguji2_nidn
               WHEN 'PENGUJI_1' THEN psk.penguji1_nidn
               WHEN 'PEMBIMBING_2' THEN sk.pembimbing2_nidn
               WHEN 'PEMBIMBING_1' THEN sk.pembimbing1_nidn
             END = ?`,
      [nidn],
    ),
    db.query(
      // the recipient is whoever holds that role's NIDN; c.user_id can be NULL
      `SELECT c.id, c.recipient_role, p.skripsi_id, p.updated_at AS waiting_since, sk.npm, m.nama
       FROM pengumpulan_berkas_final_confirmations c
       JOIN pengumpulan_berkas_final p ON p.id = c.pengumpulan_id
       JOIN skripsi sk ON sk.id = p.skripsi_id
       LEFT JOIN mahasiswa m ON m.npm = sk.npm
       LEFT JOIN sidang si ON si.id = (SELECT MAX(id) FROM sidang WHERE skripsi_id = p.skripsi_id AND jenis = 'SKRIPSI')
       LEFT JOIN pengajuan_sidang_kaprodi psk ON psk.pengajuan_sidang_id = si.pengajuan_sidang_id
       WHERE c.confirmed_at IS NULL AND p.status != 'DRAFT'
         AND CASE c.recipient_role
               WHEN 'PEMBIMBING_1' THEN sk.pembimbing1_nidn
               WHEN 'PEMBIMBING_2' THEN sk.pembimbing2_nidn
               WHEN 'PENGUJI_1' THEN psk.penguji1_nidn
               WHEN 'PENGUJI_2' THEN psk.penguji2_nidn
             END = ?`,
      [nidn],
    ),
    db.query(
      `SELECT si.id AS sidang_id, si.skripsi_id, si.jenis, si.status, sk.npm, m.nama,
              sk.pembimbing1_nidn, sk.pembimbing2_nidn, psk.penguji1_nidn, psk.penguji2_nidn,
              psk.tanggal_sidang, psk.waktu_sidang, psk.tempat_sidang
       FROM sidang si
       JOIN skripsi sk ON sk.id = si.skripsi_id
       LEFT JOIN mahasiswa m ON m.npm = sk.npm
       LEFT JOIN pengajuan_sidang_kaprodi psk ON psk.pengajuan_sidang_id = si.pengajuan_sidang_id
       WHERE si.status IN ('SCHEDULED', 'ONGOING')
         AND (sk.pembimbing1_nidn = ? OR sk.pembimbing2_nidn = ? OR psk.penguji1_nidn = ? OR psk.penguji2_nidn = ?)`,
      [nidn, nidn, nidn, nidn],
    ),
  ]);

  const partsBySidang = new Map();
  const ongoingIds = sidangRows.filter((r) => r.status === "ONGOING").map((r) => r.sidang_id);
  if (ongoingIds.length > 0) {
    const [partRows] = await db.query(
      `SELECT sidang_id, 'P' AS k, role, submitted_at FROM sidang_penilaian WHERE sidang_id IN (?)
       UNION ALL
       SELECT sidang_id, 'N' AS k, role, submitted_at FROM sidang_notulen WHERE sidang_id IN (?)
       UNION ALL
       SELECT sidang_id, 'H' AS k, NULL AS role, submitted_at FROM sidang_hasil_penilaian WHERE sidang_id IN (?)`,
      [ongoingIds, ongoingIds, ongoingIds],
    );
    for (const r of partRows) {
      const list = partsBySidang.get(r.sidang_id) ?? [];
      list.push(r);
      partsBySidang.set(r.sidang_id, list);
    }
  }

  const tasks = [
    ...outlineRows.map((r) =>
      buildTask({
        kind: "OUTLINE",
        id: r.id,
        npm: r.npm,
        nama: r.nama ?? r.npm,
        roleLabel: ROLE_LABELS[r.stage],
        title: "Outline",
        submissionNo: r.submission_no,
        cta: "Review",
        waitingSince: r.waiting_since,
        href: `/pembimbing/outline-consultations/${r.id}?tab=form-review`,
      }),
    ),
    ...skripsiRows.map((r) =>
      buildTask({
        kind: "SKRIPSI",
        id: r.id,
        npm: r.npm,
        nama: r.nama ?? r.npm,
        roleLabel: ROLE_LABELS[r.stage],
        title: `Bab ${String(r.chapter_group).replace("BAB_", "")}`,
        submissionNo: r.submission_no,
        cta: "Review",
        waitingSince: r.waiting_since,
        href: `/pembimbing/skripsi-consultations/${r.id}?tab=form-review`,
      }),
    ),
    ...revisiRows.map((r) =>
      buildTask({
        kind: "REVISI",
        id: r.id,
        npm: r.npm,
        nama: r.nama ?? r.npm,
        roleLabel: roleLabel(r.signer_role, r.jenis),
        title: r.jenis === SEMINAR ? "Revisi Pasca Seminar" : "Revisi Pasca Sidang",
        submissionNo: r.submission_no,
        cta: "Review",
        waitingSince: r.waiting_since,
        href: `/pembimbing/revisi-pasca-sidang/${r.skripsi_id}?jenis=${r.jenis}&sidangId=${r.sidang_id}&tab=form-review`,
      }),
    ),
    ...berkasRows.map((r) =>
      buildTask({
        kind: "BERKAS_FINAL",
        id: r.id,
        npm: r.npm,
        nama: r.nama ?? r.npm,
        roleLabel: ROLE_LABELS[r.recipient_role],
        title: "Berkas Final",
        submissionNo: 0,
        cta: "Konfirmasi",
        waitingSince: r.waiting_since,
        href: `/pembimbing/berkas-final/${r.skripsi_id}`,
      }),
    ),
  ]
    .map((t) => ({ ...t, days: calendarDaysSince(t.waitingSince, today) }))
    .sort(byWaitingSince);

  const sidang = sidangRows
    .map((r) => buildSidangItem(r, nidn, partsBySidang.get(r.sidang_id) ?? [], now, today))
    .sort(bySchedule);

  const count = (kind) => tasks.filter((t) => t.kind === kind).length;
  const pendingSidang = sidang.filter((s) => s.action).length;
  const pending = {
    outlineConsultation: count("OUTLINE"),
    skripsiConsultation: count("SKRIPSI"),
    sidang: pendingSidang,
    revisiPascaSidang: count("REVISI"),
    pengumpulanBerkasFinal: count("BERKAS_FINAL"),
    total: tasks.length + pendingSidang,
  };

  return { now, tasks, sidang, pending };
}

function pickStage(stages, activeRow, nidn) {
  if (activeRow && activeRow.pembimbing_nidn === nidn) return activeRow;
  const newestFirst = [...stages].sort((a, b) => b.id - a.id);
  return newestFirst.find((s) => s.pembimbing_nidn === nidn) ?? activeRow ?? newestFirst[0] ?? null;
}

// The detail endpoints open any stage of a kartu whose outline/skripsi the caller supervises.
function lecturerHref(position, outline, skripsi, data, nidn) {
  const supervises = (row) => row && (row.pembimbing1_nidn === nidn || row.pembimbing2_nidn === nidn);
  switch (position.stage) {
    case "KONSULTASI_OUTLINE": {
      const kartu = data.kartuOutlineByOutlineId.get(outline.id);
      if (!kartu || !supervises(outline)) return null;
      const stages = data.outlineStagesByKartu.get(kartu.id) ?? [];
      const stage = pickStage(stages, resolveActiveKonsultasiOutlineStage(stages, false).stageRow, nidn);
      return stage ? `/pembimbing/outline-consultations/${stage.id}` : null;
    }
    case "KONSULTASI_SKRIPSI": {
      const kartu = skripsi && data.kartuSkripsiBySkripsiId.get(skripsi.id);
      if (!kartu || !supervises(skripsi)) return null;
      const stages = data.skripsiStagesByKartu.get(kartu.id) ?? [];
      const stage = pickStage(stages, resolveActiveKonsultasiSkripsiStage(stages).stageRow, nidn);
      return stage ? `/pembimbing/skripsi-consultations/${stage.id}` : null;
    }
    case "SIDANG": {
      const sidang = skripsi && data.latestSidangBySkripsiId.get(skripsi.id);
      return sidang ? `/pembimbing/sidang/${skripsi.id}?jenis=${sidang.jenis}` : null;
    }
    case "REVISI": {
      const sidang = skripsi && data.latestSidangBySkripsiId.get(skripsi.id);
      return sidang ? `/pembimbing/revisi-pasca-sidang/${skripsi.id}?jenis=${sidang.jenis}&sidangId=${sidang.id}` : null;
    }
    case "BERKAS_FINAL": {
      const pengumpulan = skripsi && data.pengumpulanBySkripsiId.get(skripsi.id);
      return pengumpulan && pengumpulan.status !== "DRAFT" ? `/pembimbing/berkas-final/${skripsi.id}` : null;
    }
    default:
      return null;
  }
}

function waitingFor(position, nidn) {
  const holders = position.holders ?? [];
  const mine = holders.some((h) => h.nidn && h.nidn === nidn);
  const names = holders.map((h) => (h.nidn && h.nidn === nidn ? "Anda" : h.name));
  names.sort((a, b) => (b === "Anda") - (a === "Anda"));
  const fallback = {
    KAPRODI: "Kaprodi",
    MAHASISWA: "Mahasiswa",
    TERJADWAL: "Terjadwal",
    DOSEN: "Dosen",
    UNIT: "Unit",
  }[position.waitingOn];
  const label = position.waitingOn === "DOSEN" || position.waitingOn === "UNIT"
    ? names.join(", ") || fallback
    : fallback;
  return { label, onYou: mine };
}

const TASK_KIND_BY_STAGE = {
  KONSULTASI_OUTLINE: "OUTLINE",
  KONSULTASI_SKRIPSI: "SKRIPSI",
  REVISI: "REVISI",
  BERKAS_FINAL: "BERKAS_FINAL",
};

async function getStudents(nidn, now, today, tasks) {
  const taskDays = new Map();
  for (const t of tasks) {
    const key = `${t.npm}|${t.kind}`;
    if (!taskDays.has(key)) taskDays.set(key, t.days);
  }
  const data = await loadPipelineData(null, nidn);
  data.skPeriodOpen = Boolean(await getOpenPeriod());
  data.kaprodiWord = "Kaprodi";

  const students = [];
  for (const m of data.mahasiswaRows) {
    const outline = data.latestOutlineByNpm.get(m.npm);
    if (!outline || !data.matchedOutlineIds.has(outline.id)) continue;
    const position = resolveOutlinePosition(outline, data, today);
    if (!position) continue;
    const skripsi = data.skripsiByOutlineId.get(outline.id) ?? null;
    const p1 = outline.pembimbing1_nidn === nidn || skripsi?.pembimbing1_nidn === nidn;
    const p2 = outline.pembimbing2_nidn === nidn || skripsi?.pembimbing2_nidn === nidn;
    const waiting = waitingFor(position, nidn);
    const scheduledInDays = position.scheduledAt
      ? Math.round((position.scheduledAt.getTime() - today.getTime()) / DAY_MS)
      : null;
    const sidangDueNow = position.stage === "SIDANG" && position.waitingOn === "TERJADWAL" && scheduledInDays != null && scheduledInDays <= 0;
    const taskKind = TASK_KIND_BY_STAGE[position.stage];
    const waitingTaskDays = taskKind ? taskDays.get(`${m.npm}|${taskKind}`) : undefined;
    const berkasPending = position.stage === "BERKAS_FINAL" && /^Menunggu konfirmasi/.test(position.detail ?? "");
    students.push({
      npm: m.npm,
      nama: m.nama,
      roleLabel: p1 && p2 ? "Pembimbing 1 & 2" : p1 ? "Pembimbing 1" : "Pembimbing 2",
      jalur: jalurOf(outline, data, m),
      stage: position.stage,
      detail: berkasPending ? `Menunggu ${(position.holders ?? []).length} konfirmasi` : position.detail,
      waitingOn: position.waitingOn,
      waitingLabel: sidangDueNow ? "Anda" : waiting.label,
      waitingOnYou: sidangDueNow || waiting.onYou,
      daysWithoutProgress: !sidangDueNow && waiting.onYou && waitingTaskDays != null
        ? waitingTaskDays
        : daysSince(position.lastActionAt, now),
      scheduledInDays,
      inactive: m.is_active === 0,
      href: lecturerHref(position, outline, skripsi, data, nidn),
    });
  }

  students.sort((a, b) => {
    if (a.inactive !== b.inactive) return a.inactive ? 1 : -1;
    if (!a.inactive && a.waitingOnYou !== b.waitingOnYou) return a.waitingOnYou ? 1 : -1;
    const da = a.daysWithoutProgress;
    const db_ = b.daysWithoutProgress;
    if (da !== db_) {
      if (da == null) return 1;
      if (db_ == null) return -1;
      return db_ - da;
    }
    return a.npm.localeCompare(b.npm);
  });
  return students;
}

async function getDashboard(nidn) {
  const work = await getLecturerWork(nidn);
  const today = startOfDay(work.now);
  const [students, hasSignature] = await Promise.all([
    nidn ? getStudents(nidn, work.now, today, work.tasks) : [],
    dosenSignatureExists(db, nidn),
  ]);
  return {
    generatedAt: work.now,
    hasSignature,
    pending: work.pending,
    tasks: work.tasks,
    sidang: work.sidang,
    students,
  };
}

module.exports = { getLecturerWork, getDashboard };
