import crypto from 'crypto';
import env from '../config/env.js';

// Link to the recognition service on the factory network (face-service/). Tablets carry messages
// between it and this server, so everything is sealed: AES-256-GCM with a key only the two know.
// `purpose` is authenticated too, so one kind of message cannot be passed off as another.

const key = () => Buffer.from(env.face.serviceKey, 'hex');

/** Address for the tablets, or null: then this server recognises faces itself */
export const faceServiceUrl = () => (/^https:\/\//.test(env.face.serviceUrl) && /^[0-9a-f]{64}$/i.test(env.face.serviceKey) ? env.face.serviceUrl : null);

export const seal = (purpose, data) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv).setAAD(Buffer.from(purpose));
  return Buffer.concat([iv, cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]).toString('base64url');
};

/** The message, or null when it was not sealed with our key for this purpose */
export const unseal = (purpose, text) => {
  try {
    const raw = Buffer.from(String(text), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(purpose)).setAuthTag(raw.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]));
  } catch {
    return null;
  }
};

/** Only the service can fetch templates */
export const requireFaceService = (req, res, next) => {
  const expected = `Bearer ${crypto.createHmac('sha256', key()).update('face-service-sync').digest('hex')}`;
  const given = String(req.get('Authorization') || '');
  if (faceServiceUrl() && given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return next();
  return res.status(401).json({ success: false, message: 'Not authorized' });
};
