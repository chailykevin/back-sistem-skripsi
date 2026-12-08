const router = require("express").Router();
const auth = require("../middlewares/auth");
const c = require("../controllers/sekretariatDashboard.controller");

router.get("/sekretariat/dashboard", auth, c.getDashboard);

module.exports = router;
