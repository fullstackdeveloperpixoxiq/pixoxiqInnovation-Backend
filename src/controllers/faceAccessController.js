import mongoose from 'mongoose';
import { isEncryptionConfigured } from '../ai/crypto.js';
import { loadModels } from '../face/engine.js';
import { sniffImageType } from '../middleware/upload.js';
import ProductionAudit from '../models/ProductionAudit.js';
import ProductionEmployee from '../models/ProductionEmployee.js';
import ProductionSettings from '../models/ProductionSettings.js';
import { deleteProfile, endSessions, enrollProfile, findLookalikes, getProfile, isActiveInOdoo, listProfiles, recordProfile, refreshAllProfiles, refreshProfile, setProfileEnabled } from '../services/faceLogin.js';
import { isOdooEnabled, odooCall, odooRecordUrl } from '../services/odoo.js';
import { audit, safeError, syncEmployeesFromOdoo } from '../services/production.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';

// HR: who may sign in to the production kiosk with their face. The list shows HR the small
// Odoo photos (display only, not stored); templates are never returned.

const findEmployee = async (id) => {
  const employee = mongoose.isValidObjectId(id) && (await ProductionEmployee.findById(id));
  if (!employee) throw ApiError.notFound('Employee not found');
  return employee;
};

const STATUS_TEXT = {
  ready: 'Face login is ready',
  no_photo: 'there is no usable photo in Odoo',
  no_face: 'no face was found in the Odoo photo',
  multiple_faces: 'the Odoo photo shows more than one face',
  low_quality: 'the face in the Odoo photo is too small or turned away',
  inactive: 'the employee is archived in Odoo',
  outdated: 'the face must be recorded again with the camera',
};

// For HR, who is holding the camera (the sign-in messages speak to the employee)
const RECORD_TEXT = {
  bad_frames: 'The camera pictures could not be read. Please try again.',
  no_face: 'The face was not clear enough. Come closer, look straight at the camera and try again.',
  multiple_faces: 'More than one face was seen. Only the employee may be in the picture.',
  not_live: 'A live face could not be confirmed. Use even light, keep still and try again. A printed photo or a screen is not accepted.',
};

// Odoo problems become a clear message, not a server error
const fromOdoo = async (work) => {
  if (!isOdooEnabled()) throw new ApiError(409, 'Odoo is not configured');
  try {
    return await work();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, `Could not read the employee from Odoo: ${safeError(err)}`);
  }
};

const send = (res, profile) => {
  const status = profile?.status || 'inactive';
  res.json({ success: true, message: status === 'ready' ? STATUS_TEXT.ready : `Not ready: ${STATUS_TEXT[status] || status}`, data: { status } });
};

// Odoo id -> small photo as a data URL. Odoo's drawn placeholders (SVG) are not photos and are left out.
const readPhotos = async () => {
  const rows = await odooCall('hr.employee', 'search_read', { domain: [['image_1920', '!=', false]], fields: ['image_128'] });
  const photos = new Map();
  for (const { id, image_128: image } of rows) {
    const type = image && sniffImageType(Buffer.from(image, 'base64'));
    if (type) photos.set(id, `data:${type};base64,${image}`);
  }
  return photos;
};

export const listFaceAccess = asyncHandler(async (req, res) => {
  // HR may record a face next
  if (isEncryptionConfigured()) loadModels().catch((err) => console.error('[face] models not loaded:', err.message));
  const [employees, settings, profiles, photos] = await Promise.all([
    ProductionEmployee.find({}).sort('name').lean(),
    ProductionSettings.get(),
    listProfiles(),
    readPhotos().catch(() => null),
  ]);
  const byId = new Map(profiles.map((p) => [p.odooEmployeeId, p]));
  const lookalikes = findLookalikes(profiles);
  const names = new Map(employees.map((e) => [e.odooEmployeeId, e.name]));
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    data: {
      configured: isEncryptionConfigured(),
      turnedOn: settings.faceLogin,
      odooReachable: Boolean(photos),
      employees: employees.map((e) => {
        const p = byId.get(e.odooEmployeeId);
        return {
          id: String(e._id),
          name: e.name,
          badge: e.badge,
          department: e.department,
          odooActive: e.odooActive,
          kioskEnabled: e.kioskEnabled,
          hasPhoto: photos ? photos.has(e.odooEmployeeId) : null,
          photo: photos?.get(e.odooEmployeeId) || null,
          odooUrl: odooRecordUrl('hr.employee', e.odooEmployeeId),
          consentAt: p?.consentAt || null,
          consentBy: p?.consentBy || '',
          consentNote: p?.consentNote || '',
          status: p?.status || 'not_enrolled',
          source: p?.source || 'odoo',
          enabled: Boolean(p?.consentAt && p.enabled),
          enrolledAt: p?.enrolledAt || null,
          checkedAt: p?.checkedAt || null,
          looksLike: names.get(lookalikes.get(e.odooEmployeeId)) || null,
        };
      }),
    },
  });
});

// Checked before any picture is read
const readConsent = (req, employee) => {
  if (!employee.odooActive) throw ApiError.badRequest('This employee is archived in Odoo');
  if (req.body.consent !== true) throw ApiError.badRequest('Record the employee’s consent first', { consent: 'Required' });
  const note = String(req.body.note || '').trim().slice(0, 300);
  if (note.length < 5) throw ApiError.badRequest('Say where the signed consent is kept', { note: 'Required' });
  return note;
};

const turnKioskOn = async (req, employee) => {
  if (employee.kioskEnabled) return;
  await ProductionEmployee.updateOne({ _id: employee._id }, { $set: { kioskEnabled: true } });
  await audit({ action: 'employee_update', employee: employee._id, admin: req.admin._id, detail: 'kiosk enabled (face login enrolment)', ip: req.ip });
};

export const enroll = asyncHandler(async (req, res) => {
  const employee = await findEmployee(req.params.id);
  const note = readConsent(req, employee);
  // Recorded before any photo is read
  await audit({ action: 'face_consent', employee: employee._id, admin: req.admin._id, detail: note, ip: req.ip });
  await turnKioskOn(req, employee);
  send(res, await fromOdoo(() => enrollProfile(employee.odooEmployeeId, { by: req.admin.name, note })));
});

// No photo in Odoo, or an old one: HR takes pictures of the employee instead. HR only, never on the
// kiosk itself, where anyone could register their own face under someone else's name.
export const record = asyncHandler(async (req, res) => {
  const employee = await findEmployee(req.params.id);
  const note = readConsent(req, employee);
  if (!isEncryptionConfigured()) throw new ApiError(409, 'Face login needs AI_ENCRYPTION_KEY on the server');
  const id = employee.odooEmployeeId;
  // Odoo answers while the pictures are read
  const allowed = fromOdoo(() => isActiveInOdoo(id)).then((active) => {
    if (!active) throw ApiError.badRequest('This employee is archived in Odoo');
  });
  allowed.catch(() => {}); // reported by recordProfile
  const before = await getProfile(id);
  const log = (outcome, detail) => audit({ action: 'face_record', outcome, employee: employee._id, admin: req.admin._id, detail, ip: req.ip });
  let profile;
  try {
    profile = await recordProfile(id, { by: req.admin.name, note, frames: req.body.frames, allowed });
  } catch (err) {
    if (!err.reason) throw err;
    const other = err.sameAs && ((await ProductionEmployee.findOne({ odooEmployeeId: err.sameAs }).lean())?.name || 'another employee');
    await log(err.reason, other ? `same face as ${other}` : err.detail);
    // Never 401: the admin panel would sign HR out
    if (other) throw new ApiError(409, `This face is already registered for ${other}. Check that the right employee is selected and that the face on file for ${other} is really theirs.`);
    throw new ApiError(422, RECORD_TEXT[err.reason] || err.message);
  }
  await log('ok', note);
  // Recording again leaves the production manager's kiosk switch alone
  if (!before?.consentAt) await turnKioskOn(req, employee);
  send(res, profile);
});

export const refreshOne = asyncHandler(async (req, res) => {
  const employee = await findEmployee(req.params.id);
  const profile = await getProfile(employee.odooEmployeeId);
  if (!profile?.consentAt) throw ApiError.badRequest('Record the employee’s consent first');
  const updated = await fromOdoo(() => refreshProfile(profile, { force: true }));
  await audit({ action: 'face_refresh', employee: employee._id, admin: req.admin._id, outcome: updated?.status || 'inactive', ip: req.ip });
  send(res, updated);
});

export const refreshAll = asyncHandler(async (req, res) => {
  const { employees } = await fromOdoo(syncEmployeesFromOdoo);
  const faces = await refreshAllProfiles();
  await audit({ action: 'face_refresh', admin: req.admin._id, detail: `${faces.checked} checked, ${faces.failed} failed`, ip: req.ip });
  res.json({ success: true, message: `${employees} employee(s) loaded, ${faces.checked} face profile(s) checked${faces.failed ? `, ${faces.failed} failed` : ''}`, data: faces });
});

export const setEnabled = asyncHandler(async (req, res) => {
  if (typeof req.body.enabled !== 'boolean') throw ApiError.badRequest('Nothing to change');
  const employee = await findEmployee(req.params.id);
  if (!(await setProfileEnabled(employee.odooEmployeeId, req.body.enabled))) throw ApiError.badRequest('Record the employee’s consent first');
  if (!req.body.enabled) await endSessions(employee.odooEmployeeId);
  await audit({ action: req.body.enabled ? 'face_enable' : 'face_disable', employee: employee._id, admin: req.admin._id, ip: req.ip });
  res.json({ success: true, message: req.body.enabled ? 'Face login turned on' : 'Face login turned off' });
});

export const withdrawConsent = asyncHandler(async (req, res) => {
  const employee = await findEmployee(req.params.id);
  if (!(await deleteProfile(employee.odooEmployeeId))) throw ApiError.notFound('This employee has no face data');
  await endSessions(employee.odooEmployeeId);
  await audit({ action: 'face_delete', employee: employee._id, admin: req.admin._id, ip: req.ip });
  res.json({ success: true, message: 'Consent withdrawn and face data deleted' });
});

export const listEvents = asyncHandler(async (req, res) => {
  const items = await ProductionAudit.find({ $or: [{ action: /^face_/ }, { action: 'login', detail: /^face/ }] }).sort('-createdAt').limit(100).populate('employee', 'name').populate('admin', 'name').populate('device', 'name');
  res.json({ success: true, data: items });
});
