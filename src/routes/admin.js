const express = require("express");
const { executeUserRolesMigration, executeCfoMigration } = require("../controllers/migrations");

const router = express.Router();
router.get("/migrations/user-roles", executeUserRolesMigration);
router.post("/migrations/cfo-user", executeCfoMigration);

module.exports = router;
