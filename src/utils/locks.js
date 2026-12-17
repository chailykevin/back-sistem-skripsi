// Serializes everything that hands out letter numbers for a prodi. Take it before the transaction's first
// plain SELECT: that read fixes the snapshot, so a plain count after this lock sees every number
// committed while we waited. Never count with FOR SHARE instead: it locks the rows of everyone else in
// the prodi (and the gaps between them) while they wait for this lock, which is a deadlock.
async function lockProgramStudi(conn, programStudiId) {
  await conn.query(`SELECT id FROM program_studi WHERE id = ? FOR UPDATE`, [programStudiId]);
}

module.exports = { lockProgramStudi };
