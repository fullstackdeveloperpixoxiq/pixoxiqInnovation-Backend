import crypto from 'crypto';
import env from '../config/env.js';
import { decryptSecret, encryptSecret } from '../ai/crypto.js';
import { decodeImage, detectFaces, embedFace, headTurn, liveness, MODEL_VERSION, similarity } from '../face/engine.js';
import FaceChallenge from '../models/FaceChallenge.js';
import FaceProfile from '../models/FaceProfile.js';
import KioskSession from '../models/KioskSession.js';
import ProductionEmployee from '../models/ProductionEmployee.js';
import ApiError from '../utils/ApiError.js';
import { faceServiceUrl, seal as sealMessage, unseal } from './faceService.js';
import { odooCall } from './odoo.js';
import { audit } from './production.js';

// Face login for the production kiosk. It only answers "which employee is this?"; it records no
// attendance. The face comes from the Odoo photo (hr.employee.image_1920) or, when that is missing or
// too old, from pictures HR takes with a camera. Neither is stored: only an encrypted template is
// kept, and only for employees whose consent HR has recorded.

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
const saveProfile = (id, values, filter = {}) =>
  FaceProfile.findOneAndUpdate({ odooEmployeeId: id, ...WITH_CONSENT, ...filter }, { $set: { ...values, checkedAt: new Date() } }, { new: true }).lean();

const templateFromPhoto = async (buffer) => {
  const img = await decodeImage(buffer);
  if (!img) return { status: 'no_photo' };
  const faces = await detectFaces(img);
  if (!faces.length) return { status: 'no_face' };
  if (faces.length > 1) return { status: 'multiple_faces' };
  if (faces[0].width < MIN_PHOTO_FACE || Math.abs(headTurn(faces[0])) > TURNED) return { status: 'low_quality' };
  return { status: 'ready', vector: await embedFace(img, faces[0]) };
};

// Unreadable templates are left out, so HR can still open the page and enroll again
const readTemplates = (rows) => {
  const known = [];
  for (const row of rows.filter((r) => r.template)) {
    try {
      known.push({ id: row.odooEmployeeId, vector: open(row) });
    } catch (err) {
      console.error('[face] unreadable template:', err.message);
    }
  }
  return known;
};

const readEmployee = async (id, fields) =>
  (await odooCall('hr.employee', 'search_read', { domain: [['id', '=', id]], fields, limit: 1, context: { active_test: false } }))[0];

export const isActiveInOdoo = async (id) => Boolean((await readEmployee(id, ['active']))?.active);

/**
 * Checks one consenting employee against Odoo: archived employees lose their template, a changed
 * photo gives a new one (a face recorded with the camera is kept). Throws when Odoo cannot be
 * reached. Returns the saved row.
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
  // The other kind may be saved while this runs: never write over it
  if (row.source === 'camera') {
    return saveProfile(id, { status: row.modelVersion === MODEL_VERSION ? 'ready' : 'outdated', odooWriteDate: employee.write_date }, { source: 'camera' });
  }
  const save = (values) => saveProfile(id, values, { source: { $ne: 'camera' } });
  const current = row.status === 'ready' && row.modelVersion === MODEL_VERSION && !force;
  if (current && row.odooWriteDate === employee.write_date) return save({ status: 'ready' });

  const { image_1920: image } = await readEmployee(id, ['image_1920']);
  const photo = image ? Buffer.from(image, 'base64') : null;
  const photoHash = photo && crypto.createHash('sha256').update(photo).digest('hex');
  if (current && photoHash === row.photoHash) return save({ odooWriteDate: employee.write_date });

  const { status, vector } = await templateFromPhoto(photo);
  const changes = vector ? { template: seal(id, vector), modelVersion: MODEL_VERSION, photoHash, enrolledAt: new Date() } : NO_TEMPLATE;
  return save({ ...changes, status, odooWriteDate: employee.write_date });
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
    { $set: { consentAt: new Date(), consentBy: by, consentNote: note, enabled: true, source: 'odoo' } },
    { upsert: true, new: true }
  ).lean();
  return refreshProfile(row, { force: true });
};

export const setProfileEnabled = (id, enabled) =>
  FaceProfile.findOneAndUpdate({ odooEmployeeId: id, ...WITH_CONSENT }, { $set: { enabled } }, { new: true }).lean();

/** Consent withdrawn: everything about this employee's face is deleted (the audit log keeps the event) */
export const deleteProfile = (id) => FaceProfile.findOneAndDelete({ odooEmployeeId: id }).lean();

/** Pairs of employees whose faces look like the same person (neither can use face login) */
export const findLookalikes = (rows) => {
  const known = readTemplates(rows);
  const pairs = new Map();
  for (const a of known) for (const b of known) if (a !== b && similarity(a.vector, b.vector) >= env.face.threshold) pairs.set(a.id, b.id);
  return pairs;
};

// ---------- Sign-in ----------

/** One-time code for one sign-in: short-lived and bound to the tablet, so a request cannot be replayed */
export const createChallenge = async (deviceId) => {
  const id = crypto.randomBytes(24).toString('base64url');
  await FaceChallenge.create({ _id: id, device: deviceId, expiresAt: new Date(Date.now() + CHALLENGE_SECONDS * 1000) });
  // The ticket shows the recognition service that a registered tablet is asking
  return { challengeId: id, ...(faceServiceUrl() && { ticket: sealMessage('ticket', { id, exp: Math.floor(Date.now() / 1000) + CHALLENGE_SECONDS }) }) };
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
// `onFirst` gets the template of the first live picture, before the others are ready
const readFrames = async (frames, onFirst = () => {}) => {
  if (!Array.isArray(frames) || frames.length !== FRAMES || frames.some((f) => typeof f !== 'string')) throw REFUSALS.bad_frames();
  let first = true;
  const read = async (frame) => {
    const img = await decodeImage(Buffer.from(frame, 'base64'));
    if (!img) throw REFUSALS.bad_frames();
    const faces = await detectFaces(img);
    if (faces.length > 1) throw REFUSALS.multiple_faces();
    if (!faces.length || faces[0].width < MIN_CAMERA_FACE || Math.abs(headTurn(faces[0])) > FACING) throw REFUSALS.no_face();
    const [live, vector] = await Promise.all([liveness(img, faces[0]), embedFace(img, faces[0])]);
    if (first && live >= env.face.liveness) {
      first = false;
      onFirst(vector);
    }
    return { live, vector };
  };
  const pictures = await Promise.all(frames.map(read));
  const vectors = pictures.map((p) => p.vector);
  const live = pictures.reduce((sum, p) => sum + p.live, 0) / FRAMES;
  if (live < env.face.liveness) throw REFUSALS.not_live(`live score ${live.toFixed(2)}, needs ${env.face.liveness}`);
  if (vectors.some((v) => similarity(v, vectors[0]) < SAME_PERSON)) throw REFUSALS.not_live('the pictures do not show the same person');
  const sum = vectors[0].map((_, i) => vectors.reduce((s, v) => s + v[i], 0));
  const length = Math.hypot(...sum);
  return sum.map((n) => n / length);
};

/**
 * Records consent and builds the template from camera pictures HR took of the employee. They pass the
 * same checks as a sign-in. Refused when the face already belongs to someone else; an earlier
 * template stays in use until a new recording succeeds. `allowed` is a check that runs meanwhile:
 * nothing is saved when it fails.
 */
export const recordProfile = async (id, { by, note, frames, allowed }) => {
  const [vector] = await Promise.all([readFrames(frames), allowed]);
  const others = readTemplates(await FaceProfile.find({ odooEmployeeId: { $ne: id }, template: { $ne: null }, modelVersion: MODEL_VERSION }).lean());
  const [same] = others.map((o) => ({ id: o.id, score: similarity(vector, o.vector) })).sort((a, b) => b.score - a.score);
  if (same?.score >= env.face.threshold) throw Object.assign(refuse('duplicate', 409, 'This face belongs to another employee'), { sameAs: same.id });

  const now = new Date();
  const before = await getProfile(id);
  const values = {
    consentAt: now,
    consentBy: by,
    consentNote: note,
    enabled: before?.consentAt ? before.enabled : true, // recording again does not undo HR's switch
    source: 'camera',
    template: seal(id, vector),
    modelVersion: MODEL_VERSION,
    photoHash: null,
    status: 'ready',
    enrolledAt: now,
    checkedAt: now,
  };
  return FaceProfile.findOneAndUpdate({ odooEmployeeId: id }, { $set: values }, { upsert: true, new: true }).lean();
};

const inTime = (promise) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Odoo took too long')), ODOO_WAIT_MS); })]).finally(() => clearTimeout(timer));
};

// Checks around every face sign-in. `identify` finds the profile: { row, score, stillMatches(fresh) }.
// It gets `checkOdoo(row)`, to ask Odoo about a likely profile before it is sure
const signIn = async ({ deviceId, challengeId, ip }, identify, { recentIsEnough = false } = {}) => {
  let employee = null;
  try {
    // Finding and deleting in one step: the code works once
    const challenge = await FaceChallenge.findOneAndDelete({ _id: String(challengeId || ''), device: deviceId, expiresAt: { $gt: new Date() } });
    if (!challenge) throw REFUSALS.expired();
    // One check per profile: `identify` may start it early, the decision below waits for it
    const checks = new Map();
    const checkOdoo = (profile) => {
      if (!checks.has(profile)) {
        const check = inTime(refreshProfile(profile));
        check.catch(() => {}); // reported below, if this is the employee
        checks.set(profile, check);
      }
      return checks.get(profile);
    };
    const { row, score, stillMatches, ms } = await identify(checkOdoo);
    employee = await ProductionEmployee.findOne({ odooEmployeeId: row.odooEmployeeId });
    if (!row.enabled || !employee?.kioskEnabled || !employee.odooActive) throw REFUSALS.not_allowed();

    // Odoo decides: still active, still the same photo. If it is down, a recent check is accepted.
    if (recentIsEnough && Date.now() - new Date(row.checkedAt).getTime() < RECENT_MS) return { employee, score, ms, recheck: () => recheck(row) };
    let fresh = row;
    try {
      fresh = await checkOdoo(row);
    } catch (err) {
      console.error('[face] Odoo check failed:', err.message);
      if (Date.now() - new Date(row.checkedAt).getTime() > env.face.odooGraceMinutes * 60 * 1000) throw REFUSALS.unavailable();
    }
    if (!fresh?.template || !fresh.enabled) throw REFUSALS.not_allowed();
    if (fresh.photoHash !== row.photoHash && !stillMatches(fresh)) throw REFUSALS.not_recognized();
    return { employee, score, ms };
  } catch (err) {
    await audit({ action: 'face_failed', outcome: err.reason || 'error', employee: employee?._id, device: deviceId, ip, detail: err.reason ? err.detail : 'internal error' });
    if (err.reason) throw err;
    console.error('[face] sign-in failed:', err.message);
    throw REFUSALS.unavailable();
  }
};

const ENROLLED = { template: { $ne: null }, modelVersion: MODEL_VERSION };

/**
 * Who is in front of the tablet? Returns the ProductionEmployee or throws a refusal. The tablet
 * sends pictures only: it can neither name an employee nor report a match.
 */
export const recognizeEmployee = ({ frames, ...request }) =>
  signIn(request, async (checkOdoo) => {
    // Disabled employees stay in the comparison, so their face is refused and never matched to a lookalike
    const rows = await FaceProfile.find(ENROLLED).lean();
    // Odoo takes longest: ask about the likely employee while the other pictures are read. Only a
    // head start: who it is, and whether they may sign in, is decided with all pictures as always.
    const vector = await readFrames(frames, (first) => {
      try {
        checkOdoo(matchFace(first, rows).row);
      } catch {
        // No clear match in one picture
      }
    });
    return { ...matchFace(vector, rows), stillMatches: (fresh) => similarity(vector, open(fresh)) >= env.face.threshold };
  });

// ---------- Recognition service on the factory network (face-service/) ----------

// The regular Odoo sync checks every profile each 10 minutes. After such a check the employee is let
// in at once and Odoo is asked again right after: an archived or changed employee is signed out then.
const RECENT_MS = 15 * 60 * 1000;
const recheck = async (row) => {
  const fresh = await refreshProfile(row);
  if (!fresh?.template || !fresh.enabled || fresh.photoHash !== row.photoHash) await endSessions(row.odooEmployeeId);
};

/** Same decision, from the service's sealed answer. It is bound to this one-time challenge. */
export const acceptServiceResult = ({ result, ...request }) =>
  signIn(
    request,
    async () => {
      const answer = unseal('result', result);
      if (!answer || answer.cid !== request.challengeId) throw REFUSALS.bad_frames();
      if (answer.reason) throw (Object.hasOwn(REFUSALS, answer.reason) ? REFUSALS[answer.reason] : REFUSALS.unavailable)(answer.detail);
      const row = await FaceProfile.findOne({ odooEmployeeId: answer.id, ...ENROLLED }).lean();
      // Consent withdrawn or photo changed since the service last fetched the templates
      if (!row || new Date(row.enrolledAt).getTime() !== answer.v) throw REFUSALS.not_recognized();
      return { row, score: answer.score, ms: answer.ms, stillMatches: () => false };
    },
    { recentIsEnough: true }
  );

/** Templates for the service, sealed; only { unchanged } when it already has this version */
export const serviceTemplates = async (version) => {
  const rows = await FaceProfile.find(ENROLLED).sort('odooEmployeeId').lean();
  const { threshold, margin, liveness: live } = env.face;
  const limits = { threshold, margin, liveness: live };
  const current = crypto.createHash('sha256').update(JSON.stringify([limits, rows.map((r) => [r.odooEmployeeId, r.enrolledAt, r.photoHash])])).digest('hex');
  if (version === current) return { sealed: sealMessage('templates', { unchanged: true }) };
  const people = rows.flatMap((row) => {
    try {
      return [{ id: row.odooEmployeeId, v: new Date(row.enrolledAt).getTime(), t: Buffer.from(open(row).buffer).toString('base64') }];
    } catch (err) {
      console.error('[face] unreadable template:', err.message);
      return [];
    }
  });
  return { sealed: sealMessage('templates', { version: current, model: MODEL_VERSION, limits, people }) };
};
