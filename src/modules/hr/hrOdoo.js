// HR portal access to Odoo. Reuses the single Odoo connection (services/odoo.js): no new
// credentials, no MongoDB copies of employee data. Odoo stays the source of truth.
//
// Every module checks at runtime whether its Odoo model exists (the app may not be installed)
// and asks only for fields that model really has (names differ between Odoo versions).
import { isOdooEnabled, odooCall, odooFields } from '../../services/odoo.js';
import ApiError from '../../utils/ApiError.js';

// Odoo models per HR portal module. A module is available when its first model exists.
export const HR_MODELS = {
  employees: ['hr.employee'],
  departments: ['hr.department'],
  jobs: ['hr.job'],
  attendance: ['hr.attendance'],
  leave: ['hr.leave', 'hr.leave.type', 'hr.leave.allocation'],
  contracts: ['hr.version', 'hr.contract'], // Odoo 19 moved contracts to hr.version
  payroll: ['hr.payslip'],
  recruitment: ['hr.applicant', 'hr.recruitment.stage'],
  performance: ['hr.appraisal'],
  documents: ['documents.document'],
};

const modelCache = new Map(); // model -> Set(fields) | null (missing or no access)
const MODEL_TTL_MS = 10 * 60 * 1000;
let modelCacheAt = 0;

/** Fields of a model, or null when the model is missing or the API user cannot read it */
export const modelFields = async (model) => {
  if (Date.now() - modelCacheAt > MODEL_TTL_MS) {
    modelCache.clear();
    modelCacheAt = Date.now();
  }
  if (!modelCache.has(model)) {
    try {
      modelCache.set(model, await odooFields(model));
    } catch {
      modelCache.set(model, null);
    }
  }
  return modelCache.get(model);
};

/** Which HR modules this Odoo has, e.g. { employees: true, payroll: false, contracts: 'hr.version' } */
export const capabilities = async () => {
  if (!isOdooEnabled()) return { odoo: false };
  const out = { odoo: true };
  for (const [key, models] of Object.entries(HR_MODELS)) {
    if (key === 'contracts') {
      let found = null;
      for (const m of models) if (!found && (await modelFields(m))) found = m;
      out.contracts = found || false;
    } else {
      out[key] = Boolean(await modelFields(models[0]));
    }
  }
  return out;
};

/** Throws a clear 404 when an Odoo app needed by a module is not installed */
export const requireModel = async (model, moduleName) => {
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected. A superadmin can set it up in the admin panel (Settings → Odoo).');
  const fields = await modelFields(model);
  if (!fields) throw new ApiError(404, `${moduleName} is not available: the Odoo app (${model}) is not installed or the API user cannot read it.`);
  return fields;
};

/** Keeps only the fields the model has */
export const pick = (fields, wanted) => wanted.filter((f) => fields.has(f));
/** First field name that exists, e.g. the joining-date field of this Odoo version */
export const firstField = (fields, names) => names.find((f) => fields.has(f)) || null;

// Odoo many2one values come as [id, "Name"]
export const m2o = (v) => (Array.isArray(v) ? { id: v[0], name: v[1] } : null);

// Odoo errors become readable API errors instead of 500s
export const hrCall = async (model, method, params) => {
  try {
    return await odooCall(model, method, params);
  } catch (err) {
    const status = err.status && err.status >= 400 && err.status < 600 ? (err.status === 401 ? 502 : err.status) : 502;
    throw new ApiError(status, err.message || 'Odoo request failed');
  }
};

// Short cache for dashboard numbers, so a busy portal does not flood Odoo
const cache = new Map();
export const cached = async (key, ttlMs, fn) => {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await fn();
  cache.set(key, { value, until: Date.now() + ttlMs });
  return value;
};

// Odoo stores datetimes in UTC as "YYYY-MM-DD HH:MM:SS"
export const odooDateTime = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
export const odooDate = (d) => d.toISOString().slice(0, 10);
