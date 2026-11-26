"use strict";

const { DataTypes } = require("sequelize");

module.exports = {
  async up(queryInterface) {
    const columns = await queryInterface.describeTable("users");
    if (!columns.is_cfo) {
      await queryInterface.addColumn("users", "is_cfo", { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: null });
    }
    const indexes = await queryInterface.showIndex("users");
    const existing = indexes.find((index) => index.name === "users_unique_cfo");
    if (existing && (!existing.unique || existing.fields.length !== 1 || existing.fields[0].attribute !== "is_cfo")) throw new Error("El índice users_unique_cfo existente no garantiza la exclusividad de is_cfo.");
    if (!existing) await queryInterface.addIndex("users", ["is_cfo"], { unique: true, name: "users_unique_cfo" });
  },
};
