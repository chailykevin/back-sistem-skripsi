// node snapshot.js backup <dstSchema>   — copies every table of DB_NAME (structure, foreign keys, rows) into dstSchema
// node snapshot.js restore <srcSchema>  — replaces the rows of every DB_NAME table that exists in srcSchema
// node snapshot.js verify <otherSchema> — compares row counts and a checksum per table
const path = require("path");
const ROOT = path.resolve(__dirname, "../..");
require(ROOT + "/node_modules/dotenv").config({ path: ROOT + "/.env", quiet: true });
const mysql = require(ROOT + "/node_modules/mysql2/promise");
const [mode, other] = process.argv.slice(2);
(async () => {
  const live = process.env.DB_NAME;
  const c = await mysql.createConnection({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
  const tablesOf = async (schema) =>
    (await c.query(`SELECT table_name t FROM information_schema.tables WHERE table_schema=? AND table_type='BASE TABLE'`, [schema]))[0].map((r) => r.t);
  const colsOf = async (schema, t) =>
    (await c.query(
      `SELECT column_name c FROM information_schema.columns WHERE table_schema=? AND table_name=? AND extra NOT LIKE '%VIRTUAL GENERATED%' AND extra NOT LIKE '%STORED GENERATED%' ORDER BY ordinal_position`,
      [schema, t],
    ))[0].map((r) => "`" + r.c + "`");
  await c.query("SET FOREIGN_KEY_CHECKS=0");
  if (mode === "backup") {
    const [[exists]] = await c.query(`SELECT COUNT(*) n FROM information_schema.schemata WHERE schema_name=?`, [other]);
    if (exists.n) throw new Error(`${other} already exists; refusing to overwrite`);
    await c.query(`CREATE DATABASE \`${other}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await c.query(`USE \`${other}\``);
    for (const t of await tablesOf(live)) {
      // Not CREATE TABLE ... LIKE, which drops the foreign keys: their locks are part of what the suites test.
      const [[ddl]] = await c.query(`SHOW CREATE TABLE \`${live}\`.\`${t}\``);
      await c.query(ddl["Create Table"]);
      const list = (await colsOf(live, t)).join(",");
      await c.query(`INSERT INTO \`${other}\`.\`${t}\` (${list}) SELECT ${list} FROM \`${live}\`.\`${t}\``);
    }
    console.log("backed up", (await tablesOf(other)).length, "tables to", other);
  } else if (mode === "restore") {
    const tables = await tablesOf(other);
    for (const t of tables) {
      const list = (await colsOf(other, t)).join(",");
      await c.query(`DELETE FROM \`${live}\`.\`${t}\``);
      await c.query(`INSERT INTO \`${live}\`.\`${t}\` (${list}) SELECT ${list} FROM \`${other}\`.\`${t}\``);
    }
    console.log("restored", tables.length, "tables from", other);
  } else if (mode === "verify") {
    let diff = 0;
    for (const t of await tablesOf(other)) {
      const [[a]] = await c.query(`CHECKSUM TABLE \`${live}\`.\`${t}\``);
      const [[b]] = await c.query(`CHECKSUM TABLE \`${other}\`.\`${t}\``);
      const [[na]] = await c.query(`SELECT COUNT(*) n FROM \`${live}\`.\`${t}\``);
      const [[nb]] = await c.query(`SELECT COUNT(*) n FROM \`${other}\`.\`${t}\``);
      if (na.n !== nb.n || a.Checksum !== b.Checksum) {
        diff++;
        console.log(`differs: ${t} rows ${na.n} vs ${nb.n}`);
      }
    }
    console.log(diff ? `${diff} tables differ` : "all tables identical");
  } else throw new Error("mode?");
  await c.query("SET FOREIGN_KEY_CHECKS=1");
  await c.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
