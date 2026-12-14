const path = require("path");
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");

dotenv.config({ path: path.resolve(__dirname, "../.env") });

const app = express();

// Behind a reverse proxy req.ip is the proxy's address, which would put every user under one
// per-IP limit on password reset codes. TRUST_PROXY = number of proxy hops in front of the app.
if (process.env.TRUST_PROXY) {
  app.set("trust proxy", Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
}

app.use(cors({ exposedHeaders: ["Content-Disposition"] }));
app.use(express.json({ limit: "75mb" }));
app.use(express.urlencoded({ extended: true }));

const healthRoutes = require("./routes/health.routes");
app.use("/health", healthRoutes);

const dbRoutes = require("./routes/db.routes");
app.use("/db", dbRoutes);

const authRoutes = require("./routes/auth.routes");
app.use("/auth", authRoutes);

const outlineRoutes = require("./routes/outline.routes");
app.use("/outlines", outlineRoutes);

const pengajuanDisposisiPembimbing = require("./routes/pengajuanDisposisiPembimbing.routes");
app.use("/pengajuan-disposisi-pembimbing", pengajuanDisposisiPembimbing);

const dosenRoutes = require("./routes/dosen.routes");
app.use("/dosen", dosenRoutes);

const programStudiRoutes = require("./routes/programStudi.routes");
app.use("/program-studi", programStudiRoutes);

const dosenBimbingProdiRoutes = require("./routes/dosenBimbingProdi.routes");
app.use("/dosen-bimbing-prodi", dosenBimbingProdiRoutes);

const dosenUjiSidangSkripsiProdiRoutes = require("./routes/dosenUjiSidangSkripsiProdi.routes");
app.use("/dosen-uji-sidang-skripsi-prodi", dosenUjiSidangSkripsiProdiRoutes);

const usersRoutes = require("./routes/users.routes");
app.use("/users", usersRoutes);

const dummyIntegrationRoutes = require("./routes/dummyIntegration.routes");
app.use("/dummy-integration", dummyIntegrationRoutes);

const outlineSubmissionPeriodRoutes = require("./routes/outlineSubmissionPeriod.routes");
app.use("/outline-submission-periods", outlineSubmissionPeriodRoutes);

const sidangSubmissionPeriodRoutes = require("./routes/sidangSubmissionPeriod.routes");
app.use("/sidang-submission-periods", sidangSubmissionPeriodRoutes);

const skNomorAwalRoutes = require("./routes/skNomorAwal.routes");
app.use("/sk-nomor-awal", skNomorAwalRoutes);

const dataReadinessRoutes = require("./routes/dataReadiness.routes");
app.use("/kelengkapan-data", dataReadinessRoutes);

const skPenelitianRoutes = require("./routes/skPenelitian.routes");
app.use("/", skPenelitianRoutes);

const outlineConsultationRoutes = require("./routes/outlineConsultation.routes");
app.use("/", outlineConsultationRoutes);

const skripsiConsultationRoutes = require("./routes/skripsiConsultation.routes");
app.use("/", skripsiConsultationRoutes);

const skripsiRoutes = require("./routes/skripsi.routes");
app.use("/", skripsiRoutes);

const pengajuanSidangRoutes = require("./routes/pengajuanSidang.routes");
app.use("/", pengajuanSidangRoutes);

const sidangRoutes = require("./routes/sidang.routes");
app.use("/", sidangRoutes);

const revisiPascaSidangRoutes = require("./routes/revisiPascaSidang.routes");
app.use("/", revisiPascaSidangRoutes);

const pengumpulanBerkasFinalRoutes = require("./routes/pengumpulanBerkasFinal.routes");
app.use("/", pengumpulanBerkasFinalRoutes);

const skSkripsiLanjutanRoutes = require("./routes/skSkripsiLanjutan.routes");
app.use("/", skSkripsiLanjutanRoutes);

const notificationRoutes = require("./routes/notification.routes");
app.use("/notifications", notificationRoutes);

const kaprodiPendingActionsRoutes = require("./routes/kaprodiPendingActions.routes");
app.use("/", kaprodiPendingActionsRoutes);

const kaprodiReportRoutes = require("./routes/kaprodiReport.routes");
app.use("/", kaprodiReportRoutes);

const kaprodiDashboardRoutes = require("./routes/kaprodiDashboard.routes");
app.use("/", kaprodiDashboardRoutes);

const studentDashboardRoutes = require("./routes/studentDashboard.routes");
app.use("/", studentDashboardRoutes);

const lecturerPendingActionsRoutes = require("./routes/lecturerPendingActions.routes");
app.use("/", lecturerPendingActionsRoutes);

const lecturerDashboardRoutes = require("./routes/lecturerDashboard.routes");
app.use("/", lecturerDashboardRoutes);

const sekretariatPendingActionsRoutes = require("./routes/sekretariatPendingActions.routes");
app.use("/", sekretariatPendingActionsRoutes);

const sekretariatDashboardRoutes = require("./routes/sekretariatDashboard.routes");
app.use("/", sekretariatDashboardRoutes);

const institutionPendingActionsRoutes = require("./routes/institutionPendingActions.routes");
app.use("/", institutionPendingActionsRoutes);

const sekprodiPendingActionsRoutes = require("./routes/sekprodiPendingActions.routes");
app.use("/", sekprodiPendingActionsRoutes);

const notFound = require("./middlewares/notFound");
const errorHandler = require("./middlewares/errorHandler");
app.use(notFound);
app.use(errorHandler);

module.exports = app;
