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

# E2E: outline -> SK Penulisan

`outline-sk.e2e.js` runs two fresh students through outline, disposisi, konsultasi outline and SK Penulisan (up to VERIFY and the generated documents), plus failure and concurrency cases. It **writes** to the dev DB (app schema only; it never touches `widya_miko`), so back up first and restore after.

```bash
# 1. backup (suffix -2, -3 if the schema exists)
node scripts/e2e/snapshot.js backup sistem-skripsi-wd-local-bak-YYYYMMDD-outline-sk
# 2. run (starts the backend on port 3101 with SMTP at a dead port; never touches 3001)
node scripts/e2e/outline-sk.e2e.js
# 3. restore and check
node scripts/e2e/snapshot.js restore sistem-skripsi-wd-local-bak-YYYYMMDD-outline-sk
node scripts/e2e/snapshot.js verify  sistem-skripsi-wd-local-bak-YYYYMMDD-outline-sk
```

To leave the dev DB alone (e.g. while the app is in use), run it against a copy instead and drop the copy afterwards: `node scripts/e2e/snapshot.js backup <copy>`, then `DB_NAME=<copy> node scripts/e2e/outline-sk.e2e.js`.

`E2E_PDF_DIR=<folder>` also saves every PDF the run generated, one subfolder per student, to check them by eye.

Exit code 1 on any failure. Restore between runs: the script aborts if `E2E0001`/`E2E0002` already have outlines. Takes about 3 minutes (every document render launches Chromium).

## Fixtures

Created by the script (SQL, app schema): mahasiswa `E2E0001` (INF, `SKRIPSI`, "A") and `E2E0002` (BD, `SEMINAR_BISNIS_DIGITAL`, "B"), each with an active `users` row, STUDENT role and a generated signature PNG; plus six more INF students `E2E0003`-`E2E0008` and BD `E2E0009` for the disposisi regression (all must have no outlines). Picked from the dev data: two dosen eligible (`dosen_bimbing_prodi`) for both prodi with an active PEMBIMBING account and a valid SIMIKO `dsnTtd`; the Kaprodi of prodi 7 and 9 and the first active `SEKRETARIAT` user (the Kaprodi/Dekan signatures must resolve through `getStaffSignature`). Tokens are signed with `JWT_SECRET`. The SK window is `outline_submission_period` id 8, moved open/closed with SQL (original values put back at the end; restore also covers it). A `staf` row `e2e-tanpa-ttd` that SIMIKO doesn't know stands in for a Kaprodi/Dekan without a signature. Temporary tweaks undone by the script: P1's `dosen_bimbing_prodi` row for prodi 7 deleted and restored, that staff id on a prodi/fakultas, emptied fields, a `pengakhiran_skripsi` row, student signature cleared, student `is_active = 0`, a `sk_nomor_awal` row to make the number preview stale.

## Covers

1. Outline: create, non-string file 400, double create 409, 5001-char note 400, NEED_REVISION -> resubmit (new version) -> ACCEPTED, re-review 409.
2. Disposisi: A (pembimbing + transkrip + surat pengantar) and B (Form Pengajuan Topik Seminar: no pembimbing, transkrip png + KTM); 300-char alamat 400; Seminar with pembimbing / without KTM 400; NEED_REVISION, resubmit without the required re-upload 400 then 200; missing student signature at approval 400 with nothing written; APPROVED produces a PDF formulir, outline pembimbing, kartu and PEMBIMBING_2 stage; double review 409 "sudah direview"; 2 parallel approvals give one 200, one 409, one formulir.
3. Konsultasi outline: submit, submit while SUBMITTED 409, P2 NEED_REVISION -> resubmit -> CONTINUE (student told to upload, P1 notified only by that upload), P1 submit -> ACCEPTED, kartu PDF + `is_completed`. A with the SK window open: SK auto-created SUBMITTED with 5 files. B with the window closed: no SK, `SK_PENELITIAN_WAITING_PERIOD`, init 409 while closed, reopen, init 201, init again 409, submit 200.
4. SK review: `nomor_surat_perkiraan` (Sekretariat only), file NEED_REUPLOAD -> verify NEED_REVISION -> student resubmit (B `.xlsx` 400, png 200; A pdf 200) -> file VERIFIED.
5. VERIFY failures with no partial write: wrong `expectedNomorSurat` 409, non-string 400, inactive student 409, stale preview (A: `sk_nomor_awal` row inserted) 409. Success: COMPLETED, number equals the preview, `jenis_sk`, `Skep-Skripsi` / `Skep-BD701`, SK + Surat Penyelesaian PDFs (A also Surat Keterangan + Surat Pengantar), skripsi IN_PROGRESS with the right `jalur`, second VERIFY 409.
6. Concurrency: 12 parallel requests (6 SK submit on a COMPLETED SK, 6 konsultasi submit on a finished kartu) all 409 and under 20 s.
7. Early warnings (`missingSignatures` / `missingFields`), A and B: on the Kaprodi disposisi, both pembimbing + student konsultasi and Sekretariat SK reads, break one thing (student / Kaprodi / Dekan / Pembimbing 2 signature, inactive student, empty No HP, perusahaan, program studi, kode prodi, no Dekan), see exactly that warning and no signature content, see the real step refuse for the same reason with nothing written, restore, see the warning gone. Nothing shown once the step is finished or the attempt ended. With the SK window closed (B), the Kaprodi signature blocks at SK init instead. The duplicate dosen name (`NAMA_GANDA`) is tested against the loaders with a faked SIMIKO answer, since the dev data has no such Kaprodi.
8. Disposisi regression (`E2E0003`-`E2E0009`): six students create a disposisi at the same moment, 3 rounds, all 201 with one TRANSKRIP file each (no deadlock); a returned disposisi whose pembimbing 1 is no longer eligible 400 "tidak tersedia", then 200 with another dosen; a Seminar student whose tahap became SKRIPSI resubmits without pembimbing 400 "wajib diisi", with two dosen 200; the Kaprodi lists (`/outlines`, `/pengajuan-disposisi-pembimbing`) return a `summary` equal to direct counts, unchanged by `status` and paging.
9. Whole-run checks: no 500 (stderr of any 500 is printed), 500 body is the generic message with its `(Kode: XXXXXX)` matching `errorCode`, no English-looking message.

Not covered: the text printed on the generated PDFs (no PDF text library installed), the preview race that happens *during* rendering (only the stale-before-VERIFY case can be simulated without hooks), a duplicate dosen name through the API, the `GET` list endpoints apart from their `summary`.

# E2E: Admin "Cek Kelengkapan Data"

`data-readiness.e2e.js` tests `GET /kelengkapan-data`. **No backup or restore needed:** each case breaks data inside a transaction that is rolled back, and `widya_miko` is never written (a SIMIKO case missing from the dev data is faked in the query wrapper). Takes about a minute.

```bash
node scripts/e2e/data-readiness.e2e.js
```

Covers: access (401, 403 per role), no signature content in the response, the verdict on every Kaprodi/Dekan compared with `getStaffSignature`, SK period open/scheduled/over, no Sekretariat or students, missing fakultas/prodi data, Kaprodi missing/inactive/unknown to SIMIKO/duplicate name, pembimbing without a usable signature or account and fewer than two, students in the flow without a signature or an active account, and Bisnis Digital without a tahap. Needs INF with two ready pembimbing.

`outline-sk.e2e.js` also checks that the page reports the problem in every setup case where the real step blocks (Kaprodi, Dekan, kode prodi).

# E2E: Konsultasi Skripsi

`konsultasi-skripsi.e2e.js` takes three fresh students to a COMPLETED SK through the real API, then through Konsultasi Skripsi: an INF student from Bab 1 to the finished kartu, a Bisnis Digital student from Bab 1 to the Seminar pause after Bab 3, and a second INF student whose skripsi Kaprodi ends halfway. **It only runs on a copy of the dev DB:** it refuses the `DB_NAME` of `.env` and any name without `e2e` in it. `widya_miko` is never written (checksum compared at the end).

```bash
# 1. copy the dev DB
node scripts/e2e/snapshot.js backup sistem-skripsi-wd-local-e2e-konsultasi
# 2. run (starts the backend on port 3101 with SMTP at a dead port; never touches 3001)
DB_NAME=sistem-skripsi-wd-local-e2e-konsultasi node scripts/e2e/konsultasi-skripsi.e2e.js
# 3. drop the copy (in MySQL)
DROP DATABASE `sistem-skripsi-wd-local-e2e-konsultasi`;
```

Use a fresh copy for every run. `E2E_PDF_DIR=<folder>` saves the kartu PDFs. Takes about 3 minutes.

## Fixtures

Created by the script: mahasiswa `E2E0011` (INF, "A"), `E2E0012` (BD, Seminar, "B") and `E2E0013` (INF, "C"), and a `staf` row `e2e-tanpa-ttd` that SIMIKO doesn't know, standing in for a Kaprodi without a signature. Picked from the dev data: two pembimbing eligible for INF and BD with a SIMIKO signature, a third dosen, a dosen without a signature, the Kaprodi of prodi 7 and 9, a Sekretariat user. A missing signature is made by pointing the stage, skripsi or prodi at someone who has none. The SK date and the review dates are moved back before the last acceptance, so a wrong date on the kartu shows.

Every refused step is compared row by row before and after (konsultasi, kartu, skripsi, pengajuan sidang drafts and files, notifications). If the app lets one through, the test fails and puts the rows back, so the rest of the run still means something.

## Covers

1. Normal path: every Bab, Pembimbing 2 then Pembimbing 1, revision rounds, reviewer files (.pdf and .docx), the next stage opening. After CONTINUE the student is told to upload for Pembimbing 1, who is notified only by that upload.
2. The end. A: kartu PDF, skripsi COMPLETED, Skripsi drafts in the open sidang period. B: Bab 1-3 kartu, skripsi IN_PROGRESS, no Bab 4, Seminar drafts without a period, `pausedForSeminar`.
3. Missing data: a pembimbing's signature in the middle and at the last acceptance, the Kaprodi's, both, no Kaprodi, and empty printed fields (SK number and date, names, program studi). The one allowed blank, the SK of an ex-Seminar student that isn't issued yet, goes through. A crash halfway the last acceptance (a trigger) rolls everything back.
4. Wrong order: upload before starting, while a review waits, after the end; review without an upload, twice, of a finished Bab; asking for a later Bab; starting twice.
5. Wrong person: another student, another dosen, the other pembimbing, another prodi's Kaprodi, Sekretariat, no login, on writes, details, lists and the four downloads.
6. Bad input: file type, over 10 MB (exactly 10 MB is accepted), file name length, missing or non-text file or note, notes of 5001 and 70000 characters, unknown decisions.
7. Double click on start, upload, CONTINUE and the last acceptance: one succeeds, one 409, one kartu, one set of drafts.
8. Akhiri skripsi: uploads, reviews and starting are refused; reading still works.
   While a file waits for review: the pembimbing list row has `can_review: false` and `diakhiri_at`/`diakhiri_alasan`, the badge doesn't count it, the student detail has `isEnded: true` and the lecturer stage detail `kartu.isEnded: true` (both false for an active attempt).
   Kaprodi list `summary` (`total`, `sedangBerjalan`, `selesai`) equals direct DB counts and doesn't change with `status`, `stage`, `page` or `limit`; a waiting-status filter leaves ended attempts out of `data`; an empty result still carries a zero summary.
9. The kartu PDF: names, number, dates, every note and one row per review (needs `pdftotext`, part of Git for Windows; skipped without it), one page for B and two for A.
10. Six requests at once (uploads, starts, reviews). The backend is started with `DB_CONNECTION_LIMIT=3`, so six are enough to find a handler that holds one connection while asking for another. Whole run: no unexpected 500, no English-looking message.

Not covered: Bab 4-5 of a Bisnis Digital student (needs the Seminar first; only its overlap with the SK Penulisan Skripsi issue is in `konsultasi-skripsi-simultaneous.e2e.js`), a title or review changing *while* the kartu is being rendered, two dosen sharing the Kaprodi's name, the paraf images (look at the saved PDFs).

# E2E: Konsultasi Skripsi, several students at the same moment

`konsultasi-skripsi-simultaneous.e2e.js` has six students act at once in Konsultasi Skripsi and fails on any deadlock (`ER_LOCK_DEADLOCK`) or other 500. **Copy only**, like the other suites: it refuses the `DB_NAME` of `.env` and any name without `e2e` in it. Use a fresh copy per run.

```bash
node scripts/e2e/snapshot.js backup sistem-skripsi-wd-local-e2e-ks-simultan
DB_NAME=sistem-skripsi-wd-local-e2e-ks-simultan E2E_ROUNDS=10 node scripts/e2e/konsultasi-skripsi-simultaneous.e2e.js
```

`E2E_ROUNDS` (default 10) is the number of rounds per scenario (the last-acceptance scenarios run at most 6), `E2E_PORT` defaults to 3101, `CASE=<regex>` runs only the scenarios whose name matches. The backend is started with a pool of 3 connections.

## Fixtures

Twelve students created by the script: INF `E2E0091`-`E2E0096` and Bisnis Digital `E2E0081`-`E2E0086`, each with an active account and signature, an ACCEPTED outline, a COMPLETED SK and a skripsi. Two dosen eligible for INF and BD with a SIMIKO signature are Pembimbing 1 and 2. Before every round the kartu, stages, submissions, reviews and sidang drafts of the students are deleted and rebuilt in the state the scenario needs.

## Covers

Six first uploads for Pembimbing 2, six Lanjut, six Diterima of a middle Bab, uploads and Lanjut of neighbouring students, uploads for Pembimbing 1 and Diterima, revised uploads mixed with Lanjut and Perlu Revisi of both pembimbing, Bisnis Digital uploads and Lanjut in Bab 1-3, and the last acceptances (INF Bab 5, BD Bab 3, and both mixed; they also create the Sidang draft with its system files and the kartu PDF). Each scenario checks: nobody is refused by a deadlock, every answer is a success, the rows written match the answers. Last: no 500 and no `[error XXXXXX]` line in the whole run (those lines are printed). Before the fix in `upsertSystemFile` about half of the last acceptances were refused.

Then "Terbitkan SK Penulisan Skripsi during …": a Bisnis Digital student past the Seminar (SQL: a COMPLETED Seminar pengajuan and sidang, a bridge row `WAITING_SEKRETARIAT`) uploads Bab 4, gets Lanjut on Bab 4, or gets Diterima on Bab 5 while Sekretariat issues the SK, the two requests sent 1.2 s / 0.6 s / 0.2 s apart in both orders and together. Checks: no deadlock, both succeed (a "Data … berubah" 409 is retried once, only allowed in the Bab 5 pair), and after the Bab 5 pair the stored kartu and the Sidang Skripsi draft's kartu both print the issued SK number (needs `pdftotext`). Before the 2026-12-19 fix 15 of 42 such pairs gave the student or pembimbing a 500, and 8 of 14 Bab 5 pairs stored the kartu without the SK number.

# E2E: server freeze in Pengajuan Sidang, Sidang, Berkas Final

`sidang-freeze.e2e.js` is about one problem: an action that holds a database connection while it asks the pool for another freezes the whole backend once enough people do it at the same moment. The backend is started with `DB_CONNECTION_LIMIT=3`, and for each action six people send it at once. **It only runs on a copy of the dev DB**, like `konsultasi-skripsi.e2e.js`. `widya_miko` is never written (checksum compared at the end).

```bash
# 1. copy the dev DB
node scripts/e2e/snapshot.js backup sistem-skripsi-wd-local-e2e-freeze
# 2. run (starts the backend on port 3101 with SMTP at a dead port; never touches 3001)
DB_NAME=sistem-skripsi-wd-local-e2e-freeze node scripts/e2e/sidang-freeze.e2e.js
# 3. drop the copy (in MySQL)
DROP DATABASE `sistem-skripsi-wd-local-e2e-freeze`;
```

Use a fresh copy for every run. Takes about half a minute; an action that freezes adds at least 10 seconds and a backend restart, so the next one is still tested. The summary at the end says per action whether it freezes.

## Fixtures

Created with SQL: INF students `E2E0021` to `E2E0026` with Konsultasi Skripsi finished, and `E2E0027`, the other user who must still be able to use the app. The state each action needs (form submitted, sidang ongoing, revisi finished, ...) is also set with SQL just before it, so a freeze in one action doesn't affect the next.

## Covers

`initKaprodi` (new form, and form already there), `reviewFileKaprodi`, `reviewKaprodi`, `initPengajuanSidang` (draft already there, and new draft), `submitPengajuanSidang`, `submitNotulen`, `initPengumpulan`, and `forward` of the SK Penulisan Skripsi bridge. For each one:

1. All six are answered within 20 seconds, with success. Each request has its own student, so it goes through every lookup instead of stopping at an early refusal.
2. Another user can still use the app afterwards.
3. The rows are written for all six students.

Then the 10 second limit on waiting for a connection (`src/db.js`). The test locks three outlines, so three requests hold all the connections: other requests get a 503 after 10 seconds, the server log names the action and the user, the three still finish once the lock is gone, and no connection is lost. Because of this limit a freeze shows up as 503s, which the summary counts as `FREEZES`.

A MySQL deadlock (`ER_LOCK_DEADLOCK`, a 500) between two students whose brand-new pengajuan gets its system files at the same moment used to be tolerated here and sent again; it is fixed (`upsertSystemFile` only deletes a row that exists), so any 500 now fails the run.

Not covered: the workflows themselves (wrong order, wrong person, bad input), and six requests for the same student.

# E2E: several people at the same moment in disposisi and SK Penulisan

`simultaneous.e2e.js` sends six actions at once and checks that MySQL refuses none of them with a deadlock (`ER_LOCK_DEADLOCK`, a 500), that no two letters get the same number, and that the rows written match the answers. **It only runs on a copy of the dev DB**, and the copy must have its foreign keys (`snapshot.js` keeps them since 2026-12-17): part of these deadlocks come from the locks foreign keys take.

```bash
node scripts/e2e/snapshot.js backup sistem-skripsi-wd-local-e2e-serentak
DB_NAME=sistem-skripsi-wd-local-e2e-serentak node scripts/e2e/simultaneous.e2e.js
DROP DATABASE `sistem-skripsi-wd-local-e2e-serentak`;   # in MySQL
```

Takes about 3 minutes. Each case runs 8 rounds (`E2E_ROUNDS` to change): a deadlock needs the right timing, so use more rounds (e.g. 40) after changing a lock. Students `E2E0031`-`E2E0036` (INF) and `E2E0041`-`E2E0046` (BD); the state before each round is set with SQL.

Covers: disposisi submit with and without surat pengantar, mixed, and in two prodi; resubmit that newly needs a surat pengantar; Kaprodi approvals; all three together; students submitting their SK; SK VERIFY in one prodi, in two prodi, and while disposisi are sent. Two SKs of one prodi can't both get the number they printed, so a 409 is allowed there.

Not covered: Pengajuan Sidang and later steps, SK init (Halaman Persetujuan), the SK Penulisan Skripsi bridge.

# E2E: Konsultasi Outline

`konsultasi-outline.e2e.js` tests Konsultasi Outline from the moment Kaprodi approved the disposisi up to the SK auto-submit. **It only runs on a copy of the dev DB** (with its foreign keys, like `simultaneous.e2e.js`).

```bash
node scripts/e2e/snapshot.js backup sistem-skripsi-wd-local-e2e-konsultasi-outline
DB_NAME=sistem-skripsi-wd-local-e2e-konsultasi-outline node scripts/e2e/konsultasi-outline.e2e.js
DROP DATABASE `sistem-skripsi-wd-local-e2e-konsultasi-outline`;   # in MySQL
```

Use a fresh copy for every run (the students are created once). Takes about 3 minutes with the default 8 rounds. `E2E_ROUNDS` repeats the same-moment cases (use 40 or more after changing a lock), `CASE=<regex>` runs only the same-moment cases whose name matches (the other sections always run), `E2E_PDF_DIR=<folder>` saves the kartu and Halaman Persetujuan. Students `E2E0051`-`E2E0056` (INF) and `E2E0061` (BD); the state before each case is set with SQL.

Covers:
1. Title change approved by both pembimbing: bad proposals (too short, no reason, same title, 256 characters) write nothing; a decision is required while a proposal waits; one pending at a time; Pembimbing 1 refused with 409 when the title changed since the proposal; the new title on the outline, kartu and Halaman Persetujuan; the SK with its 5 files; the student's notifications; nothing accepted after the end.
2. Title rejected by Pembimbing 1 with Perlu Revisi, a new proposal after that, the final acceptance with the SK window closed, then SK init once it opens; a reviewer file and who may download it (Kaprodi of another prodi, another student and Sekretariat may not); the Kaprodi detail lists it.
3. Wrong person (the other pembimbing, the student, Kaprodi), another student's upload and detail, another prodi's Kaprodi, six bad reviews, double clicks on Lanjut, upload and Diterima.
4. Kaprodi ends the attempt while a file waits for review: the review is refused; the student is not in "Perlu Saya Review" and that list agrees with the badge; monitoring keeps the row as ended and not reviewable; both detail pages say `isEnded`.
5. Six students at the same moment (uploads, uploads with a title proposal, Lanjut, Perlu Revisi, Pembimbing 1 uploads, Kaprodi approvals, final acceptances with the SK auto-submit, and mixes of neighbouring students): no deadlock, every answer a success, and the rows match each answer. Whole run: no 500.

Not covered: the PDF text (look at the saved PDFs), a Bisnis Digital student, a missing signature (covered by `outline-sk.e2e.js`).
