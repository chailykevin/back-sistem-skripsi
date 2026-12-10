const router = require("express").Router();
const auth = require("../middlewares/auth");
const controller = require("../controllers/skNomorAwal.controller");

router.get("/", auth, controller.list);
router.put("/", auth, controller.upsert);
router.delete("/:id", auth, controller.remove);

module.exports = router;
