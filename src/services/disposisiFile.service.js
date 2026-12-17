// A DELETE that matches nothing gap-locks the end of the index, so two concurrent creates of a
// new pengajuan deadlock. Only delete when a row exists.
async function upsertFileByType(
  conn,
  pengajuanDisposisiPembimbingId,
  fileType,
  fileContent,
  fileName,
) {
  const [existing] = await conn.query(
    `SELECT id FROM pengajuan_disposisi_pembimbing_file
     WHERE pengajuan_disposisi_pembimbing_id = ? AND file_type = ?
     LIMIT 1`,
    [pengajuanDisposisiPembimbingId, fileType],
  );

  if (existing.length > 0) {
    await conn.query(
      `DELETE FROM pengajuan_disposisi_pembimbing_file
       WHERE pengajuan_disposisi_pembimbing_id = ? AND file_type = ?`,
      [pengajuanDisposisiPembimbingId, fileType],
    );
  }

  await conn.query(
    `INSERT INTO pengajuan_disposisi_pembimbing_file (
       pengajuan_disposisi_pembimbing_id, file_type, file_content, file_name
     ) VALUES (?, ?, ?, ?)`,
    [pengajuanDisposisiPembimbingId, fileType, fileContent, fileName],
  );
}

module.exports = { upsertFileByType };
