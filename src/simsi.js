// SK and letter numbers take their month and printed date from this process's clock, and the MySQL
// server's own clock (CURRENT_TIMESTAMP) is WIB. Pin WIB before anything reads a Date, so a host
// running in UTC doesn't date documents issued between 00:00 and 07:00 WIB on the previous day.
// An explicit TZ in the environment still wins.
process.env.TZ = process.env.TZ || "Asia/Jakarta";

const app = require("./app");

const port = Number(process.env.PORT ?? 3001);

app.listen(port, "0.0.0.0", () => {
  console.log(`Server running on http://localhost:${port}`);
});
