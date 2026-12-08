import Admin from '../models/Admin.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import Role, { BUILT_IN_ROLES } from '../models/Role.js';
import { cleanPermissions, sectionCatalog } from '../config/sections.js';

// Built-in role or a role name added in Settings. Returns the stored spelling, or null.
const resolveRole = async (value) => {
  const name = String(value || '').trim();
  if (!name) return null;
  if (BUILT_IN_ROLES.includes(name)) return name;
  const role = await Role.findOne({ nameKey: name.toLowerCase() });
  return role ? role.name : null;
};

// Superadmins have full access (no ticks); everyone else gets exactly the ticked sections
const applyAccess = (admin, role, permissions) => {
  admin.role = role;
  admin.permissions = role === 'superadmin' ? undefined : cleanPermissions(permissions);
};

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    throw ApiError.badRequest('Email and password are required');
  }

  const admin = await Admin.findOne({ email: email.toLowerCase().trim() }).select('+password');
  if (!admin || !(await admin.comparePassword(password))) {
    throw ApiError.unauthorized('Invalid email or password');
  }
  if (!admin.isActive) throw ApiError.forbidden('This account has been disabled');

  admin.lastLogin = new Date();
  await admin.save({ validateBeforeSave: false });

  res.json({ success: true, message: `Welcome back, ${admin.name}`, data: { token: admin.generateToken(), admin } });
});

export const getMe = asyncHandler(async (req, res) => {
  res.json({ success: true, data: req.admin });
});

export const updateProfile = asyncHandler(async (req, res) => {
  const { name, email } = req.body;
  if (typeof name === 'string') req.admin.name = name;
  if (typeof email === 'string') req.admin.email = email;
  await req.admin.save();
  res.json({ success: true, message: 'Profile updated', data: req.admin });
});

export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) throw ApiError.badRequest('Current and new password are required');
  if (String(newPassword).length < 8) throw ApiError.badRequest('New password must be at least 8 characters');

  const admin = await Admin.findById(req.admin._id).select('+password');
  if (!(await admin.comparePassword(String(currentPassword)))) {
    throw ApiError.badRequest('Current password is incorrect');
  }

  admin.password = String(newPassword);
  await admin.save();

  // Old tokens are now invalid, issue a fresh one
  res.json({ success: true, message: 'Password changed', data: { token: admin.generateToken() } });
});

// ---------- Admin user management (superadmin only) ----------

export const listAdmins = asyncHandler(async (req, res) => {
  const admins = await Admin.find().sort('createdAt');
  res.json({ success: true, data: admins });
});

export const createAdmin = asyncHandler(async (req, res) => {
  const { name, email, password, role, permissions } = req.body;
  const roleName = await resolveRole(role);
  if (!roleName) throw ApiError.badRequest('Choose a valid role');
  const admin = new Admin({ name, email, password });
  applyAccess(admin, roleName, permissions);
  await admin.save();
  res.status(201).json({ success: true, message: 'Admin created', data: admin });
});

export const updateAdmin = asyncHandler(async (req, res) => {
  const admin = await Admin.findById(req.params.id);
  if (!admin) throw ApiError.notFound('Admin not found');
  if (admin.id === req.admin.id && (req.body.isActive === false || (req.body.role && req.body.role !== 'superadmin'))) {
    throw ApiError.badRequest('You cannot disable or demote your own account');
  }
  ['name', 'email'].forEach((key) => {
    if (typeof req.body[key] === 'string') admin[key] = req.body[key];
  });
  if (req.body.role !== undefined || req.body.permissions !== undefined) {
    const roleName = req.body.role !== undefined ? await resolveRole(req.body.role) : admin.role;
    if (!roleName) throw ApiError.badRequest('Choose a valid role');
    // Older accounts keep their built-in access until someone saves ticks for them
    const permissions = req.body.permissions !== undefined ? req.body.permissions : admin.permissions;
    if (roleName === 'superadmin' || Array.isArray(permissions)) applyAccess(admin, roleName, permissions);
    else admin.role = roleName;
  }
  if (typeof req.body.isActive === 'boolean') admin.isActive = req.body.isActive;
  if (req.body.password) admin.password = String(req.body.password);
  await admin.save();
  res.json({ success: true, message: 'Admin updated', data: admin });
});

export const deleteAdmin = asyncHandler(async (req, res) => {
  if (req.params.id === req.admin.id) throw ApiError.badRequest('You cannot delete your own account');
  const admin = await Admin.findByIdAndDelete(req.params.id);
  if (!admin) throw ApiError.notFound('Admin not found');
  res.json({ success: true, message: 'Admin deleted', data: { id: admin.id } });
});

// ---------- Sections and role names (Settings > Admin users) ----------

export const listSections = asyncHandler(async (req, res) => {
  res.json({ success: true, data: sectionCatalog() });
});

export const listRoles = asyncHandler(async (req, res) => {
  const custom = await Role.find().sort('name');
  res.json({
    success: true,
    data: [...BUILT_IN_ROLES.map((name) => ({ id: name, name, builtIn: true })), ...custom.map((r) => ({ id: r.id, name: r.name, builtIn: false }))],
  });
});

const roleNameFrom = (body) => {
  const name = String(body?.name || '').trim().replace(/s+/g, ' ');
  if (name.length < 2 || name.length > 40) throw ApiError.badRequest('Role name must be 2-40 characters');
  if (BUILT_IN_ROLES.includes(name.toLowerCase())) throw ApiError.badRequest('That role already exists');
  return name;
};

export const createRole = asyncHandler(async (req, res) => {
  const name = roleNameFrom(req.body);
  if (await Role.exists({ nameKey: name.toLowerCase() })) throw ApiError.badRequest('That role already exists');
  const role = await Role.create({ name });
  res.status(201).json({ success: true, message: 'Role added', data: { id: role.id, name: role.name, builtIn: false } });
});

// Renaming a role also renames it on every account that uses it
export const updateRole = asyncHandler(async (req, res) => {
  const role = await Role.findById(req.params.id).catch(() => null);
  if (!role) throw ApiError.notFound('Role not found (built-in roles cannot be renamed)');
  const name = roleNameFrom(req.body);
  const clash = await Role.findOne({ nameKey: name.toLowerCase(), _id: { $ne: role._id } });
  if (clash) throw ApiError.badRequest('That role already exists');
  const previous = role.name;
  role.name = name;
  await role.save();
  if (previous !== name) await Admin.updateMany({ role: previous }, { $set: { role: name } });
  res.json({ success: true, message: 'Role renamed', data: { id: role.id, name: role.name, builtIn: false } });
});
