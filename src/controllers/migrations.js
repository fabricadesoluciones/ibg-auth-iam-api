const { sequelize } = require("../models/connection");
const userRolesMigration = require("../../migrations/20261112000100-create-user-roles");
const cfoMigration = require("../../migrations/20261126120000-add-unique-cfo-user");

const executeUserRolesMigration = async (req, res, next) => {
  try {
    const environment = `${process.env.NODE_ENV || ""} ${process.env.APP_ENV || ""} ${process.env.ENVIRONMENT || ""}`.toLowerCase();
    if (/production|prod/.test(environment)) {
      return res.status(404).json({ code: -1, message: "Ruta no disponible" });
    }
    await userRolesMigration.up(sequelize.getQueryInterface());
    return res.json({ code: 1, message: "Migración user_roles aplicada correctamente" });
  } catch (error) {
    next(error);
  }
};

const executeCfoMigration = async (req, res, next) => {
  try {
    const stage = String(process.env.ENVIRONMENT || process.env.APP_ENV || "").toLowerCase();
    if (["prod", "production"].includes(stage)) return res.status(404).json({ code: -1, message: "Ruta no disponible" });
    await cfoMigration.up(sequelize.getQueryInterface());
    return res.json({ code: 1, message: "Campo is_cfo e índice único verificados correctamente." });
  } catch (error) { next(error); }
};

module.exports = { executeUserRolesMigration, executeCfoMigration };
