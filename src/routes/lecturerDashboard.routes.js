const router = require("express").Router();
const auth = require("../middlewares/auth");
const c = require("../controllers/lecturerDashboard.controller");

router.get("/lecturer/dashboard", auth, c.getDashboard);

module.exports = router;
