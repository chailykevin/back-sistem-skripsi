-- Backstop for SK numbering. nextNomorSk (skNumber.service.js) gives each SK the number
-- "SKs issued this month + starting number", which stays unique only as long as no issued SK is
-- ever deleted or has its completed_at moved. With these indexes a duplicate makes the issuing
-- transaction fail (ER_DUP_ENTRY, rolled back) instead of printing the same number twice.
-- NULLs are allowed many times, so SKs not yet issued are unaffected.
-- Limit: the Skep-Skripsi counter is shared by both tables; a clash between a row of one table
-- and a row of the other is not caught here.
-- Checked on 2026-12-10: neither table has duplicate nomor_surat values.

ALTER TABLE pengajuan_sk_penelitian
  ADD UNIQUE KEY uq_pengajuan_sk_penelitian_nomor_surat (nomor_surat);

ALTER TABLE pengajuan_sk_skripsi_lanjutan
  ADD UNIQUE KEY uq_pengajuan_sk_skripsi_lanjutan_nomor_surat (nomor_surat);
