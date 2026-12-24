import crypto from 'crypto';
import env from '../config/env.js';
import { decryptSecret, encryptSecret } from '../ai/crypto.js';
import { decodeImage, detectFaces, embedFace, headTurn, liveness, MODEL_VERSION, similarity } from '../face/engine.js';
import FaceChallenge from '../models/FaceChallenge.js';
import FaceProfile from '../models/FaceProfile.js';
import KioskSession from '../models/KioskSession.js';
import ProductionEmployee from '../models/ProductionEmployee.js';
import ApiError from '../utils/ApiError.js';
import { odooCall } from './odoo.js';
import { audit } from './production.js';

// Face login for the production kiosk. It only answers "which employee is this?"; it records no
// attendance. Photos come from Odoo (hr.employee.image_1920) and are never stored: only an
// encrypted template is kept, and only for employees whose consent HR has recorded.

const CHALLENGE_SECONDS = 45;
const ODOO_WAIT_MS = 5000;
const MIN_PHOTO_FACE = 60; // pixels
const MIN_CAMERA_FACE = 90;
const FACING = 0.3; // |head turn| below this = looking at the camera
const TURNED = 0.4;
const FRAMES = 3; // pictures per sign-in
const SAME_PERSON = 0.5; // between those pictures

const NO_TEMPLATE = { template: null, modelVersion: null, photoHash: null };

// The employee id is encrypted with the template, so one cannot be swapped for another in the database
const seal = (id, vector) => encryptSecret(JSON.stringify([id, Buffer.from(vector.buffer).toString('base64')]));
const open = (row) => {
  const [id, data] = JSON.parse(decryptSecret(row.template));
  if (id !== row.odooEmployeeId) throw new Error(`face template of employee ${row.odooEmployeeId} belongs to someone else`);
  return new Float32Array(new Uint8Array(Buffer.from(data, 'base64')).buffer);
};

const WITH_CONSENT = { consentAt: { $ne: null } };

export const getProfile = (id) => FaceProfile.findOne({ odooEmployeeId: id }).lean();
export const listProfiles = () => FaceProfile.find({}).lean();

export const endSessions = (odooEmployeeId) =>
  ProductionEmployee.findOne({ odooEmployeeId }).then((e) => e && KioskSession.updateMany({ employee: e._id, endedAt: null }, { $set: { endedAt: new Date() } }));

// Consent may be withdrawn while a photo is being processed: never save a template after that
const saveProfile = (id, values) =>
  FaceProfile.findOneAndUpdate({ odooEmployeeId: id, ...WITH_CONSENT }, { $set: { ...values, checkedAt: new Date() } }, { new: true }).lean();

const templateFromPhoto = async (buffer) => {
  const img = await decodeImage(buffer);
  if (!img) return { status: 'no_photo' };
  const faces = await detectFaces(img);
  if (!faces.length) return { status: 'no_face' };
  if (faces.length > 1) return { status: 'multiple_faces' };
  if (faces[0].width < MIN_PHOTO_FACE || Math.abs(headTurn(faces[0])) > TURNED) return { status: 'low_quality' };
  return { status: 'ready', vector: await embedFace(img, faces[0]) };
};

const readEmployee = async (id, fields) =>
  (await odooCall('hr.employee', 'search_read', { domain: [['id', '=', id]], fields, limit: 1, context: { active_test: false } }))[0];

/**
 * Checks one consenting employee against Odoo: archived employees lose their template, a changed
 * photo gives a new one. Throws when Odoo cannot be reached. Returns the saved row.
 */
export const refreshProfile = async (row, { force = false } = {}) => {
  const id = row.odooEmployeeId;
  const employee = await readEmployee(id, ['active', 'write_date']);
  if (!employee?.active) {
    await ProductionEmployee.updateOne({ odooEmployeeId: id }, { $set: { odooActive: false } });
    await endSessions(id);
    // Back in Odoo later = HR records consent again
    return saveProfile(id, { ...NO_TEMPLATE, status: 'inactive', consentAt: null });
  }
  const current = row.status === 'ready' && row.modelVersion === MODEL_VERSION && !force;
  if (current && row.odooWriteDate === employee.write_date) return saveProfile(id, { status: 'ready' });

  const { image_1920: image } = await readEmployee(id, ['image_1920']);
  const photo = image ? Buffer.from(image, 'base64') : null;
  const photoHash = photo && crypto.createHash('sha256').update(photo).digest('hex');
  if (current && photoHash === row.photoHash) return saveProfile(id, { odooWriteDate: employee.write_date });

  const { status, vector } = await templateFromPhoto(photo);
  const changes = vector ? { template: seal(id, vector), modelVersion: MODEL_VERSION, photoHash: photoHash, enrolledAt: new Date() } : NO_TEMPLATE;
  return saveProfile(id, { ...changes, status, odooWriteDate: employee.write_date });
};

/** All consenting employees, one by one (runs with the regular Odoo sync) */
export const refreshAllProfiles = async (options) => {
  const rows = await FaceProfile.find(WITH_CONSENT).lean();
  const result = { checked: 0, failed: 0 };
  for (const row of rows) {
    try {
      await refreshProfile(row, options);
      result.checked += 1;
    } catch (err) {
      result.failed += 1;
      console.error(`[face] employee ${row.odooEmployeeId} not refreshed:`, err.message);
    }
  }
  return result;
};

/** Records consent and builds the template from the Odoo photo */
export const enrollProfile = async (id, { by, note }) => {
  const row = await FaceProfile.findOneAndUpdate(
    { odooEmployeeId: id },
    { $set: { consentAt: new Date(), consentBy: by, consentNote: note, enabled: true } },
    { upsert: true, new: true }
  ).lean();
  return refreshProfile(row, { force: true });
};

export const setProfileEnabled = (id, enabled) =>
  FaceProfile.findOneAndUpdate({ odooEmployeeId: id, ...WITH_CONSENT }, { $set: { enabled } }, { new: true }).lean();

/** Consent withdrawn: everything about this employee's face is deleted (the audit log keeps the event) */
export const deleteProfile = (id) => FaceProfile.findOneAndDelete({ odooEmployeeId: id }).lean();

/** Pairs of employees whose Odoo photos look like the same person (neither can use face login) */
export const findLookalikes = (rows) => {
  const known = [];
  for (const row of rows.filter((r) => r.template)) {
    try {
      known.push({ id: row.odooEmployeeId, vector: open(row) });
    } catch (err) {
      console.error('[face] unreadable template:', err.message); // HR can still open the page and re-enroll
    }
  }
  const pairs = new Map();
  for (const a of known) for (const b of known) if (a !== b && similarity(a.vector, b.vector) >= env.face.threshold) pairs.set(a.id, b.id);
  return pairs;
};

// ---------- Sign-in ----------

/** One-time code for one sign-in: short-lived and bound to the tablet, so a request cannot be replayed */
export const createChallenge = async (deviceId) => {
  const id = crypto.randomBytes(24).toString('base64url');
  await FaceChallenge.create({ _id: id, device: deviceId, expiresAt: new Date(Date.now() + CHALLENGE_SECONDS * 1000) });
  return { challengeId: id };
};

// `detail` (a score) goes to the audit log only, never to the tablet
const refuse = (reason, status, message, detail = '') => Object.assign(new ApiError(status, message, { reason }), { reason, detail });
const REFUSALS = {
  expired: () => refuse('expired', 401, 'That took too long. Please try again.'),
  bad_frames: () => refuse('bad_frames', 400, 'The camera pictures could not be read. Please try again.'),
  no_face: () => refuse('no_face', 401, 'Your face was not clear enough. Come closer, look at the camera and try again.'),
  multiple_faces: () => refuse('multiple_faces', 401, 'More than one face was seen. Please stand alone in front of the tablet.'),
  not_live: (detail) => refuse('not_live', 401, 'We could not confirm a live face. Please try again or use your PIN.', detail),
  not_recognized: (detail) => refuse('not_recognized', 401, 'Face not recognized. Try again or use your employee ID and PIN.', detail),
  ambiguous: () => refuse('ambiguous', 401, 'We could not be sure who you are. Please use your employee ID and PIN.'),
  not_allowed: () => refuse('not_allowed', 403, 'Face login is not available for you. Use your employee ID and PIN, or ask your manager.'),
  unavailable: () => refuse('unavailable', 503, 'Face login cannot be checked right now. Please use your employee ID and PIN.'),
};

/** Best match when it is clearly above the threshold and clearly ahead of everyone else */
export const matchFace = (vector, rows) => {
  const [best, second] = rows.map((row) => ({ row, score: similarity(vector, open(row)) })).sort((a, b) => b.score - a.score);
  if (!best || best.score < env.face.threshold) throw REFUSALS.not_recognized(best && `best match ${best.score.toFixed(2)}, needs ${env.face.threshold}`);
  if (second && best.score - second.score < env.face.margin) throw REFUSALS.ambiguous();
  return best;
};

// Pictures of one person facing the camera -> their template (the average, so one poor picture matters less)
// shortcut: photos and screens are only caught by the anti-spoofing models, add an active check
// (blink or head turn) if someone gets in with a picture or video
const readFrames = async (frames) => {
  if (!Array.isArray(frames) || frames.length !== FRAMES || frames.some((f) => typeof f !== 'string')) throw REFUSALS.bad_frames();
  const vectors = [];
  let live = 0;
  for (const frame of frames) {
    const img = await decodeImage(Buffer.from(frame, 'base64'));
    if (!img) throw REFUSALS.bad_frames();
    const faces = await detectFaces(img);
    if (faces.length > 1) throw REFUSALS.multiple_faces();
    if (!faces.length || faces[0].width < MIN_CAMERA_FACE || Math.abs(headTurn(faces[0])) > FACING) throw REFUSALS.no_face();
    live += (await liveness(img, faces[0])) / FRAMES;
    vectors.push(await embedFace(img, faces[0]));
  }
  if (live < env.face.liveness) throw REFUSALS.not_live(`live score ${live.toFixed(2)}, needs ${env.face.liveness}`);
  if (vectors.some((v) => similarity(v, vectors[0]) < SAME_PERSON)) throw REFUSALS.not_live('the pictures do not show the same person');
  const sum = vectors[0].map((_, i) => vectors.reduce((s, v) => s + v[i], 0));
  const length = Math.hypot(...sum);
  return sum.map((n) => n / length);
};

const inTime = (promise) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Odoo took too long')), ODOO_WAIT_MS); })]).finally(() => clearTimeout(timer));
};

/**
 * Who is in front of the tablet? Returns the ProductionEmployee or throws a refusal. The tablet
 * sends pictures only: it can neither name an employee nor report a match.
 */
export const recognizeEmployee = async ({ deviceId, challengeId, frames, ip }) => {
  let employee = null;
  try {
    // Finding and deleting in one step: the code works once
    const challenge = await FaceChallenge.findOneAndDelete({ _id: String(challengeId || ''), device: deviceId, expiresAt: { $gt: new Date() } });
    if (!challenge) throw REFUSALS.expired();
    const vector = await readFrames(frames);

    // Disabled employees stay in the comparison, so their face is refused and never matched to a lookalike
    const { row, score } = matchFace(vector, await FaceProfile.find({ template: { $ne: null }, modelVersion: MODEL_VERSION }).lean());
    employee = await ProductionEmployee.findOne({ odooEmployeeId: row.odooEmployeeId });
    if (!row.enabled || !employee?.kioskEnabled || !employee.odooActive) throw REFUSALS.not_allowed();

    // Odoo decides: still active, still the same photo. If it is down, a recent check is accepted.
    let fresh = row;
    try {
      fresh = await inTime(refreshProfile(row));
    } catch (err) {
      console.error('[face] Odoo check failed:', err.message);
      if (Date.now() - new Date(row.checkedAt).getTime() > env.face.odooGraceMinutes * 60 * 1000) throw REFUSALS.unavailable();
    }
    if (!fresh?.template || !fresh.enabled) throw REFUSALS.not_allowed();
    if (fresh.photoHash !== row.photoHash && similarity(vector, open(fresh)) < env.face.threshold) throw REFUSALS.not_recognized();
    return { employee, score };
  } catch (err) {
    await audit({ action: 'face_failed', outcome: err.reason || 'error', employee: employee?._id, device: deviceId, ip, detail: err.reason ? err.detail : 'internal error' });
    if (err.reason) throw err;
    console.error('[face] sign-in failed:', err.message);
    throw REFUSALS.unavailable();
  }
};
