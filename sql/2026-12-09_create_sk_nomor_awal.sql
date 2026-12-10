-- Starting SK number per prodi, month and letter code. The monthly SK number only counts SKs the
-- system issued, so in the launch month (when Sekretariat already issued some SKs on paper) the
-- first number would repeat a paper one. A row here makes that month start at nomor_awal: the next
-- number is (SKs the system issued that month) + nomor_awal. No row means it starts at 1.
-- jenis_sk picks the counter: SKRIPSI = Skep-Skripsi (shared by the first SK and the Seminar bridge
-- SK), SEMINAR_BISNIS_DIGITAL = Skep-BD701. Managed by Admin (/sk-nomor-awal).
CREATE TABLE sk_nomor_awal (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  program_studi_id     BIGINT UNSIGNED NOT NULL,
  tahun                SMALLINT UNSIGNED NOT NULL,
  bulan                TINYINT UNSIGNED NOT NULL,
  jenis_sk             ENUM('SKRIPSI','SEMINAR_BISNIS_DIGITAL')
                         CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  nomor_awal           INT UNSIGNED NOT NULL,
  updated_by_user_id   BIGINT UNSIGNED NULL,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_sk_nomor_awal (program_studi_id, tahun, bulan, jenis_sk),
  CONSTRAINT fk_sk_nomor_awal_prodi FOREIGN KEY (program_studi_id)
    REFERENCES program_studi (id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT fk_sk_nomor_awal_user FOREIGN KEY (updated_by_user_id)
    REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT chk_sk_nomor_awal_bulan CHECK (bulan BETWEEN 1 AND 12),
  CONSTRAINT chk_sk_nomor_awal_nomor CHECK (nomor_awal BETWEEN 1 AND 999)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
