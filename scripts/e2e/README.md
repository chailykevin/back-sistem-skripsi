# E2E: Kaprodi "Akhiri skripsi"

`akhiri-skripsi.e2e.js` exercises `GET/POST /outlines/:id/akhiri` and its side effects against the dev DB (`DB_NAME` in `.env`). It **writes** (SQL fixtures plus real API writes), so back up first and restore after.

```bash
# 1. backup (refuses if the schema exists)
node scripts/e2e/snapshot.js backup sistem-skripsi-wd-local-bak-YYYYMMDD-akhiri
# 2. run (starts the backend itself on port 3101, SMTP pointed at a dead port; never touches 3001)
node scripts/e2e/akhiri-skripsi.e2e.js
# 3. restore and check
node scripts/e2e/snapshot.js restore sistem-skripsi-wd-local-bak-YYYYMMDD-akhiri
node scripts/e2e/snapshot.js verify  sistem-skripsi-wd-local-bak-YYYYMMDD-akhiri
```

Exit code 1 on any failure. Re-running without restoring fails (the attempts are already ended).

Tokens are signed directly with `JWT_SECRET` (SIMIKO logins are bypassed). Users are looked up from the DB.

## Fixtures

The test picks outlines by id from the 2026-12-09 dev data (A=220, B=38, C=37, D=219, E=36, F=118, G=120, plus 119 optional) and aborts if one is missing. Adjust the ids at the top of `run()` if the dev data changes. Temporary tweaks it makes: disposisi of A set SUBMITTED, A's Pembimbing 2 stage set SUBMITTED, B's skripsi set COMPLETED, C's SK `completed_at` moved 19 months back.

## Covers

1. Preview access: Kaprodi of the prodi 200; other prodi 404 (GET and POST); student 404; no token 401; unknown id 404.
2. End before a skripsi exists (A): 201, second POST 409, `pengakhiran_skripsi` row, notifications to student and pembimbing, guarded writes (student konsultasi outline submit, lecturer review) 409 with the ended message and the stage untouched, `/outlines/latest` and `/student/dashboard` show `restart.kind = DIBATALKAN` with the note and the "Mulai skripsi baru" card, every unfinished journey step is locked, a new outline is accepted (201), a second one is refused.
3. Blocking rules and no row written: SK SUBMITTED (MENUNGGU_SEKRETARIAT), sidang SCHEDULED (SIDANG_BERJALAN), Skripsi LULUS (SUDAH_LULUS), outline SUBMITTED (OUTLINE_BELUM_DITERIMA), skripsi GAGAL (SUDAH_GAGAL).
4. SK kedaluwarsa: not offered for a fresh SK, 400 when forced, offered after backdating; ending as SK_KEDALUWARSA.
5. Counts: Kaprodi pending-actions (disposisi, total), pipeline, pembimbing pending-actions and dashboard before/after; cohort summary has `dibatalkan` and `kedaluwarsa`; recap and list endpoints still 200.
6. Validation: bad alasan, blank/oversized catatan, SK_KEDALUWARSA without an SK.
7. Student in Konsultasi Skripsi (B): end with skripsi_id recorded, then konsultasi skripsi submit/init, pengajuan sidang init and pengajuan sidang Kaprodi init all 409 with the ended message.

Not covered: revisi/lanjutan/ujian ulang guards, BD after a passed Seminar (MAHASISWA_AKTIF), the Sekretariat/lecturer/report lists' `diakhiri_*` columns.
