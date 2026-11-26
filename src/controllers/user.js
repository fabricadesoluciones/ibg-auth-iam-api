const { Op, col, cast, where } = require("sequelize");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { assertDatabaseConfigured } = require("../database");
const { User, Role, Company, UserCompany, UserPermission, RolePermission, UserRole } = require("../models");
const { sendEmail, buildProviderWelcomeEmail } = require("../services/emailService");

const userAttributes = [
  "id",
  "name",
  "role_id",
  "email",
  "status",
  "temporary_password",
  "email_verified_at",
  "password_reset_attempts",
  "last_failed_login",
  "is_ldap",
  "microsoft_payload",
  "mfa_enabled",
  "is_cfo",
  "is_active",
];
const text = (value) => String(value ?? "").trim();
const positiveInt = (value, fallback) => {
  const parsed = Number.parseInt(text(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const optionalPositiveInt = (value) => {
  const parsed = Number.parseInt(text(value), 10);
  return text(value) && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};
const flag = (value) => {
  const normalized = text(value).toLowerCase();
  if (["si", "sí", "yes", "true", "1"].includes(normalized)) return true;
  if (["no", "false", "0"].includes(normalized)) return false;
  return null;
};
const serialize = (user) => {
  return {
  id: user.id,
  name: user.name,
  role_id: user.role_id ? Number(user.role_id) : null,
  roleIds: (user.role_assignments || []).length
    ? user.role_assignments.map((assignment) => Number(assignment.role_id)).filter(Number.isInteger)
    : user.role_id ? [Number(user.role_id)] : [],
  email: user.email,
  status: user.status,
  temporary_password: user.temporary_password,
  email_verified_at: user.email_verified_at,
  password_reset_attempts: user.password_reset_attempts,
  last_failed_login: user.last_failed_login,
  is_ldap: user.is_ldap,
  microsoft_payload: user.microsoft_payload,
  mfa_enabled: user.mfa_enabled,
  is_cfo: Boolean(user.is_cfo),
  is_active: user.is_active,
  companyIds: (user.companies || [])
    .map((company) => Number(company.id))
    .filter(Number.isInteger),
  };
};
const companyInclude = {
  model: Company,
  as: "companies",
  attributes: ["id"],
  through: { attributes: [] },
  required: false,
};
const roleAssignmentInclude = { model: UserRole, as: "role_assignments", attributes: ["role_id"], required: false };
const normalizeCompanyIds = (value) => [
  ...new Set(
    (Array.isArray(value) ? value : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0),
  ),
];
const ADMIN_ROLE_ID = 1;
const assertAdminCapacity = async ({ user, roleIds, isActive, transaction }) => {
  if (!roleIds.includes(ADMIN_ROLE_ID) || !Boolean(isActive)) return;
  const isAlreadyActiveAdmin = user && Boolean(user.is_active) && Number(user.role_id) === ADMIN_ROLE_ID;
  if (isAlreadyActiveAdmin) return;
  const activeAdmins = await User.count({ where: { role_id: ADMIN_ROLE_ID, is_active: true }, transaction });
  if (activeAdmins >= 2) {
    const error = new Error("Solo pueden existir dos usuarios activos con el rol Admin.");
    error.statusCode = 400;
    throw error;
  }
};
const loadUser = (id, options = {}) =>
  User.findByPk(id, {
    attributes: userAttributes,
    include: [companyInclude, roleAssignmentInclude],
    ...options,
  });
const replaceCompanies = async (userId, companyIds, transaction) => {
  const existing = await Company.findAll({
    where: { id: { [Op.in]: companyIds } },
    attributes: ["id"],
    transaction,
  });
  if (existing.length !== companyIds.length) {
    const error = new Error("Una o mas empresas no existen");
    error.statusCode = 400;
    throw error;
  }
  await UserCompany.destroy({ where: { user_id: userId }, transaction });
  if (companyIds.length)
    await UserCompany.bulkCreate(
      companyIds.map((company_id) => ({ user_id: userId, company_id })),
      { transaction },
    );
};
const normalizeRoleIds = (value) => [
  ...new Set((Array.isArray(value) ? value : []).map(optionalPositiveInt).filter(Boolean)),
];
const isProviderRole = (role) =>
  String(role?.name || "").trim().toLowerCase().includes("proveedor");
const providerPortalUrl = () =>
  String(process.env.PROVIDER_PORTAL_URL || "http://localhost:8080").replace(/\/$/, "");
const validateRoleIds = async (roleIds, transaction) => {
  if (!roleIds.length) return [];
  const roles = await Role.findAll({
    where: { id: { [Op.in]: roleIds } },
    attributes: ["id"],
    transaction,
  });
  if (roles.length !== roleIds.length) {
    const error = new Error("Uno o mas roles seleccionados no existen");
    error.statusCode = 400;
    throw error;
  }
  return roleIds;
};
const replaceUserPermissions = async (userId, roleIds, transaction) => {
  const rolePermissions = await RolePermission.findAll({
    where: { role_id: { [Op.in]: roleIds } },
    attributes: ["permission_id"],
    raw: true,
    transaction,
  });
  const permissionIds = [...new Set(rolePermissions.map((row) => Number(row.permission_id)).filter(Number.isInteger))];
  await UserPermission.destroy({ where: { user_id: userId }, force: true, transaction });
  if (permissionIds.length)
    await UserPermission.bulkCreate(permissionIds.map((permission_id) => ({ user_id: userId, permission_id })), { transaction });
};
const replaceUserRoles = async (userId, roleIds, transaction) => {
  await UserRole.destroy({ where: { user_id: userId }, transaction });
  if (roleIds.length) await UserRole.bulkCreate(roleIds.map((role_id) => ({ user_id: userId, role_id })), { transaction });
};

const getUsers = async (req, res, next) => {
  try {
    assertDatabaseConfigured();
    const query = req.query;
    const page = positiveInt(query.page, 1);
    const limit = Math.min(positiveInt(query.limit, 10), 100);
    const sortField = ["id", "name", "email"].includes(String(query.sortField))
      ? String(query.sortField)
      : "id";
    const sortOrder =
      String(query.sortOrder ?? "asc").toLowerCase() === "desc"
        ? "DESC"
        : "ASC";
    const and = [];
    const search = text(query.search);
    const roleFilter = text(query.role);
    const companyFilter = text(query.company);
    const companyId = optionalPositiveInt(query.company);

    const findRoleIds = async (term) =>
      (
        await Role.findAll({
          attributes: ["id"],
          where: { name: { [Op.like]: `%${term}%` } },
          raw: true,
        })
      )
        .map((role) => Number(role.id))
        .filter(Number.isFinite);

    const filters = {};
    if (search) {
      const roleIds = await findRoleIds(search);
      filters[Op.or] = [
        { name: { [Op.like]: `%${search}%` } },
        { email: { [Op.like]: `%${search}%` } },
        where(cast(col("users.id"), "CHAR"), { [Op.like]: `%${search}%` }),
        where(cast(col("users.role_id"), "CHAR"), { [Op.like]: `%${search}%` }),
        ...(roleIds.length ? [{ role_id: { [Op.in]: roleIds } }] : []),
      ];
    }
    if (text(query.id))
      and.push(
        where(cast(col("users.id"), "CHAR"), {
          [Op.like]: `%${text(query.id)}%`,
        }),
      );
    if (text(query.name))
      and.push({ name: { [Op.like]: `%${text(query.name)}%` } });
    if (text(query.email))
      and.push({ email: { [Op.like]: `%${text(query.email)}%` } });
    if (roleFilter) {
      const roleIds = await findRoleIds(roleFilter);
      and.push(
        roleIds.length ? { role_id: { [Op.in]: roleIds } } : { role_id: -1 },
      );
    }
    const tipo = text(query.tipo).toLowerCase();
    const mfa = text(query.mfa).toLowerCase();
    const estado = text(query.estado).toLowerCase();
    if ("interno".startsWith(tipo) && tipo) and.push({ is_ldap: 1 });
    if ("proveedor".startsWith(tipo) && tipo) and.push({ is_ldap: 0 });
    if ("activo".startsWith(mfa) && mfa) and.push({ mfa_enabled: 1 });
    if ("pendiente".startsWith(mfa) && mfa)
      and.push({ mfa_enabled: { [Op.in]: [0, false] } });
    if ("activo".startsWith(estado) && estado) and.push({ is_active: 1 });
    if ("bloqueado".startsWith(estado) && estado)
      and.push({ is_active: { [Op.in]: [0, false] } });
    if (and.length) filters[Op.and] = and;

    const companyInclude = {
      model: Company,
      as: "companies",
      attributes: ["id"],
      through: { attributes: [] },
      required: Boolean(companyFilter),
      ...(companyFilter
        ? {
            where: {
              [Op.or]: [
                { legal_name: { [Op.like]: `%${companyFilter}%` } },
                ...(companyId ? [{ id: companyId }] : []),
              ],
            },
          }
        : {}),
    };
    const { count, rows } = await User.findAndCountAll({
      attributes: userAttributes,
      include: [companyInclude, roleAssignmentInclude],
      where: filters,
      order: [[sortField, sortOrder]],
      limit,
      offset: (page - 1) * limit,
      distinct: true,
    });
    res.json({
      code: rows.length ? 1 : -1,
      message: rows.length ? "Success" : "No Content",
      data: rows.map(serialize),
      meta: {
        page,
        limit,
        total: count,
        totalPages: Math.max(1, Math.ceil(count / limit)),
      },
    });
  } catch (error) {
    next(error);
  }
};

const getDeletedUsers = async (req, res, next) => {
  try {
    assertDatabaseConfigured();
    const page = positiveInt(req.query.page, 1);
    const limit = Math.min(positiveInt(req.query.limit, 10), 100);
    const sortField = ["id", "name", "email"].includes(
      String(req.query.sortField),
    )
      ? String(req.query.sortField)
      : "id";
    const sortOrder =
      String(req.query.sortOrder ?? "asc").toLowerCase() === "desc"
        ? "DESC"
        : "ASC";
    const { count, rows } = await User.findAndCountAll({
      attributes: userAttributes,
      include: [companyInclude, roleAssignmentInclude],
      paranoid: false,
      where: { deleted_at: { [Op.ne]: null } },
      order: [[sortField, sortOrder]],
      limit,
      offset: (page - 1) * limit,
      distinct: true,
    });
    res.json({
      code: rows.length ? 1 : -1,
      message: rows.length ? "Success" : "No Content",
      data: rows.map(serialize),
      meta: {
        page,
        limit,
        total: count,
        totalPages: Math.max(1, Math.ceil(count / limit)),
      },
    });
  } catch (error) {
    next(error);
  }
};

const getUserById = async (req, res, next) => {
  try {
    assertDatabaseConfigured();
    const id = positiveInt(req.params.id, null);
    if (!id) {
      return res
        .status(400)
        .json({ code: -1, message: "Id de usuario invalido", data: {} });
    }
    const user = await User.findByPk(id, {
      attributes: userAttributes,
      include: [companyInclude, roleAssignmentInclude],
      // Matches the legacy detail endpoint, which can retrieve soft-deleted users.
      paranoid: false,
    });
    if (!user) {
      return res
        .status(404)
        .json({ code: -1, message: "Usuario no encontrado", data: {} });
    }
    return res.json({ code: 1, message: "Success", data: serialize(user) });
  } catch (error) {
    next(error);
  }
};

const createUser = async (req, res, next) => {
  try {
    assertDatabaseConfigured();
    const {
      name,
      email,
      role_id,
      is_ldap = false,
      mfa_enabled = false,
      is_active = true,
    } = req.body || {};
    const roleIds = normalizeRoleIds(req.body.roleIds ?? [role_id]);
    const requestedPrimaryRoleId = optionalPositiveInt(req.body.primaryRoleId);
    const primaryRoleId = roleIds.includes(requestedPrimaryRoleId)
      ? requestedPrimaryRoleId
      : roleIds[0] || null;
    if (!text(name) || !text(email) || !roleIds.length) {
      return res
        .status(400)
        .json({ code: -1, message: "Se requiere nombre, correo, y rol." });
    }
    const normalizedEmail = text(email).toLowerCase();
    const existingUser = await User.findOne({
      where: { email: normalizedEmail },
      // El índice único de email incluye usuarios con baja lógica; debemos
      // detectarlos antes de intentar el INSERT para devolver una guía útil.
      paranoid: false,
    });
    if (existingUser)
      return res
        .status(409)
        .json({
          code: -1,
          message: existingUser.deleted_at
            ? "Este usuario está en Eliminados. Ve a Eliminados para restaurarlo."
            : "El email ya esta registrado",
        });
    const companyIds = normalizeCompanyIds(req.body.companyIds);
    const roles = await Role.findAll({
      where: { id: { [Op.in]: roleIds } },
      attributes: ["id", "name"],
    });
    const isProvider = !Boolean(is_ldap) &&
      (Boolean(mfa_enabled) || roles.some(isProviderRole));
    if (flag(req.body.is_cfo) === true && isProvider) return res.status(400).json({ code: -1, message: "El usuario CFO debe ser interno." });
    const temporaryPassword = isProvider
      ? crypto.randomBytes(9).toString("base64url")
      : null;
    const user = await User.sequelize.transaction(async (transaction) => {
      await validateRoleIds(roleIds, transaction);
      await assertAdminCapacity({
        roleIds,
        isActive: Boolean(is_active),
        transaction,
      });
      const created = await User.create(
        {
          name: text(name),
          email: normalizedEmail,
          role_id: primaryRoleId,
          is_ldap: Boolean(is_ldap),
          mfa_enabled: isProvider || Boolean(mfa_enabled),
          is_cfo: flag(req.body.is_cfo) === true ? true : null,
          is_active: Boolean(is_active),
          status: isProvider ? "pending" : Boolean(is_active) ? "active" : "inactive",
          password_hash: temporaryPassword
            ? await bcrypt.hash(temporaryPassword, 10)
            : null,
          temporary_password: isProvider,
          email_verified_at: isProvider ? null : new Date(),
          activation_token: isProvider ? crypto.randomUUID() : null,
          password_reset_attempts: 0,
          last_failed_login: null,
        },
        { transaction },
      );
      await replaceCompanies(created.id, companyIds, transaction);
      await replaceUserRoles(created.id, roleIds, transaction);
      await replaceUserPermissions(created.id, roleIds, transaction);
      return loadUser(created.id, { transaction });
    });
    if (isProvider) {
      await sendEmail({
        to: normalizedEmail,
        ...buildProviderWelcomeEmail({
          name: user.name,
          email: normalizedEmail,
          temporaryPassword,
          loginUrl: providerPortalUrl(),
        }),
      });
    }
    res
      .status(201)
      .json({ code: 1, message: "Success", data: serialize(user) });
  } catch (error) {
    if (error.name === "SequelizeUniqueConstraintError" && (error.fields?.is_cfo !== undefined || error.parent?.message?.includes("users_unique_cfo"))) return res.status(409).json({ code: -1, message: "Ya existe un usuario asignado como CFO. Desmarca primero al usuario actual." });
    next(error);
  }
};

const updateUser = async (req, res, next) => {
  try {
    assertDatabaseConfigured();
    const id = positiveInt(req.params.id, null);
    if (!id)
      return res
        .status(400)
        .json({ code: -1, message: "Id de usuario invalido", data: {} });
    const user = await User.findByPk(id);
    if (!user)
      return res
        .status(404)
        .json({ code: -1, message: "No encontrado", data: {} });
    const body = req.body || {};
    const requestedRoleId =
      body.role_id === undefined ? undefined : optionalPositiveInt(body.role_id);
    const requestedRoleIds =
      body.roleIds === undefined
        ? requestedRoleId === undefined
          ? undefined
          : requestedRoleId
            ? [requestedRoleId]
            : []
        : normalizeRoleIds(body.roleIds);
    const requestedPrimaryRoleId = optionalPositiveInt(body.primaryRoleId);
    if (
      requestedRoleId !== undefined &&
      requestedRoleId !== null &&
      !(await Role.findByPk(requestedRoleId))
    )
      return res
        .status(400)
        .json({ code: -1, message: "El rol seleccionado no existe" });
    const updates = {};
    if (body.is_cfo !== undefined) updates.is_cfo = flag(body.is_cfo) === true ? true : null;
    for (const key of [
      "name",
      "role_id",
      "is_ldap",
      "mfa_enabled",
      "is_active",
    ])
      if (body[key] !== undefined)
        updates[key] =
          key === "name"
            ? text(body[key])
            : key === "role_id"
              ? requestedRoleId
              : body[key];
    if (body.email !== undefined)
      updates.email = text(body.email).toLowerCase();
    if (updates.is_active !== undefined && !user.temporary_password)
      updates.status = updates.is_active ? "active" : "inactive";
    if (updates.is_cfo === true || (updates.is_cfo === undefined && user.is_cfo)) {
      const selectedRoles = await Role.findAll({ where: { id: { [Op.in]: requestedRoleIds === undefined ? [Number(user.role_id)].filter(Boolean) : requestedRoleIds } }, attributes: ["id", "name"] });
      const ldap = updates.is_ldap === undefined ? Boolean(user.is_ldap) : flag(updates.is_ldap) === true;
      const mfa = updates.mfa_enabled === undefined ? Boolean(user.mfa_enabled) : flag(updates.mfa_enabled) === true;
      if (selectedRoles.some(isProviderRole) || (!ldap && mfa)) return res.status(400).json({ code: -1, message: "El usuario CFO debe ser interno." });
    }
    const updated = await User.sequelize.transaction(async (transaction) => {
      const roleIds = requestedRoleIds === undefined ? [Number(user.role_id)].filter(Boolean) : requestedRoleIds;
      await validateRoleIds(roleIds, transaction);
      const primaryRoleId = roleIds.includes(requestedPrimaryRoleId)
        ? requestedPrimaryRoleId
        : roleIds.includes(requestedRoleId)
          ? requestedRoleId
          : roleIds[0] || null;
      await assertAdminCapacity({
        user,
        roleIds,
        isActive: updates.is_active === undefined ? user.is_active : updates.is_active,
        transaction,
      });
      if (requestedRoleIds !== undefined) updates.role_id = primaryRoleId;
      await user.update(updates, { transaction });
      if (body.companyIds !== undefined)
        await replaceCompanies(
          id,
          normalizeCompanyIds(body.companyIds),
          transaction,
        );
      if (requestedRoleIds !== undefined)
        await replaceUserRoles(id, roleIds, transaction);
      if (requestedRoleIds !== undefined)
        await replaceUserPermissions(id, roleIds, transaction);
      return loadUser(id, { transaction });
    });
    res.json({ code: 1, message: "Success", data: serialize(updated) });
  } catch (error) {
    if (error.name === "SequelizeUniqueConstraintError" && (error.fields?.is_cfo !== undefined || error.parent?.message?.includes("users_unique_cfo"))) return res.status(409).json({ code: -1, message: "Ya existe un usuario asignado como CFO. Desmarca primero al usuario actual." });
    next(error);
  }
};

const deleteUser = async (req, res, next) => {
  try {
    assertDatabaseConfigured();
    const user = await User.findByPk(req.params.id);
    if (!user)
      return res
        .status(404)
        .json({ code: -1, message: "No encontrado", data: {} });
    await User.sequelize.transaction(async (transaction) => {
      if (user.is_cfo) await user.update({ is_cfo: null }, { transaction });
      await user.destroy({ transaction });
    });
    res.json({ code: 1, message: "Success", data: null });
  } catch (error) {
    next(error);
  }
};

const restoreUser = async (req, res, next) => {
  try {
    assertDatabaseConfigured();
    const user = await User.findByPk(req.params.id, { paranoid: false });
    if (!user)
      return res
        .status(404)
        .json({ code: -1, message: "No encontrado", data: {} });
    await user.restore();
    const restored = await loadUser(user.id);
    res.json({ code: 1, message: "Success", data: serialize(restored) });
  } catch (error) {
    next(error);
  }
};

const resetUserPassword = async (req, res, next) => {
  try {
    assertDatabaseConfigured();
    const password = text(req.body?.password);
    if (password.length < 6)
      return res.status(400).json({
        code: -1,
        message: "La contrasena debe tener al menos 6 caracteres",
      });
    const user = await User.findByPk(req.params.id);
    if (!user)
      return res
        .status(404)
        .json({ code: -1, message: "Usuario no encontrado" });
    if (user.is_ldap)
      return res.status(400).json({
        code: -1,
        message: "No se puede resetear la contrasena de un usuario LDAP",
      });
    await user.update({
      password_hash: await bcrypt.hash(password, 10),
      temporary_password: false,
      status: user.is_active ? "active" : "inactive",
      password_reset_attempts: 0,
      last_failed_login: null,
    });
    res.json({
      code: 1,
      message: "Contrasena actualizada correctamente",
      data: { id: user.id },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getUsers,
  getDeletedUsers,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
  restoreUser,
  resetUserPassword,
};
