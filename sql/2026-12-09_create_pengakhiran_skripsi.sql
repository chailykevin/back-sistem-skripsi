-- Kaprodi "Akhiri skripsi": one row per thesis attempt that Kaprodi ended, so the student can
-- start over with a new outline. Keyed by outline_id because the outline is the only record that
-- exists at every stage (there is no skripsi row before SK VERIFY); skripsi_id is filled when one
-- existed. Neither outline nor skripsi changes: the attempt's rows keep their statuses as history
-- and count as frozen because this row exists. See AKHIRI_SKRIPSI.md.
CREATE TABLE pengakhiran_skripsi (
  id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  outline_id            BIGINT UNSIGNED NOT NULL,
  skripsi_id            BIGINT UNSIGNED NULL,
  alasan                ENUM('DIBATALKAN','SK_KEDALUWARSA')
                          CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  catatan               TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  diakhiri_oleh_user_id BIGINT UNSIGNED NULL,
  created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_pengakhiran_skripsi_outline (outline_id),
  UNIQUE KEY uq_pengakhiran_skripsi_skripsi (skripsi_id),
  CONSTRAINT fk_pengakhiran_skripsi_outline FOREIGN KEY (outline_id)
    REFERENCES outline (id) ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_pengakhiran_skripsi_skripsi FOREIGN KEY (skripsi_id)
    REFERENCES skripsi (id) ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_pengakhiran_skripsi_user FOREIGN KEY (diakhiri_oleh_user_id)
    REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
