import Message from '../models/Message.js';
import EnquirySyncLog from '../models/EnquirySyncLog.js';
import StoredFile from '../models/StoredFile.js';
import env from '../config/env.js';
import { redact } from '../ai/redact.js';
import { isOdooEnabled, odooCall, odooFields } from './odoo.js';

// Website enquiry -> Odoo CRM lead (crm.lead), safe to retry.
//
//  - The enquiry is always saved in MongoDB first; Odoo being down never loses it.
//  - One worker at a time: an atomic lease on the record (expires if the worker dies).
//  - No duplicate leads: the lead name carries the enquiry reference. A retry first looks for a
//    lead with that reference (an earlier attempt may have created it and lost the response)
//    and links it instead of creating another.
//  - The lead id is stored as soon as Odoo returns it, before attachments are sent, so a failed
//    attachment never causes a second lead. Attachments already sent are remembered.
//  - Every attempt is logged in EnquirySyncLog (ids, outcome, timing, redacted error only).

export const MAX_ATTEMPTS = 10;
const LEASE_MS = 3 * 60 * 1000;
const log = (...args) => console.log('[odoo]', ...args);

const backoffMs = (attempt) => Math.min(60 * 1000 * 2 ** Math.max(attempt - 1, 0), 6 * 60 * 60 * 1000);

/** Marker put in the lead name and searched on retry (legacy messages have no reference) */
const markerOf = (doc) => doc.reference || `MSG-${doc._id}`;

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const leadDescription = (doc) => {
  const rows = [
    ['Enquiry reference', markerOf(doc)],
    ['Product / service', doc.interest],
    ['Country / location', doc.country],
    ['Company', doc.company],
    ['Attachments', doc.attachments?.length ? `${doc.attachments.length} file(s), attached to this lead` : ''],
  ].filter(([, v]) => v);
  return [
    `<p>${rows.map(([k, v]) => `<b>${esc(k)}:</b> ${esc(v)}`).join('<br/>')}</p>`,
    `<p><b>Enquiry</b><br/>${esc(doc.message).replace(/\n/g, '<br/>')}</p>`,
    '<p><small>Submitted through the PIXOXIQ website enquiry form</small></p>',
  ].join('');
};

// Country text -> res.country id (by ISO code or name), cached
const countryCache = new Map();
const countryId = async (text) => {
  const key = String(text || '').trim().toLowerCase();
  if (!key) return null;
  if (!countryCache.has(key)) {
    const field = /^[a-z]{2}$/.test(key) ? 'code' : 'name';
    const [found] = await odooCall('res.country', 'search_read', { domain: [[field, '=ilike', key]], fields: ['id'], limit: 1 });
    countryCache.set(key, found?.id || null);
  }
  return countryCache.get(key);
};

/** crm.lead values for an enquiry, only with fields that exist on this Odoo */
export const leadValues = async (doc) => {
  const fields = await odooFields('crm.lead');
  const title = [doc.interest, doc.name].filter(Boolean).join(' – ');
  const vals = {
    name: `[${markerOf(doc)}] Website enquiry – ${title}${doc.company ? ` (${doc.company})` : ''}`.slice(0, 250),
    contact_name: doc.name,
    email_from: doc.email,
    partner_name: doc.company || false,
    description: leadDescription(doc),
  };
  const phone = doc.phone || doc.whatsapp;
  if (fields.has('phone')) vals.phone = phone || false;
  if (fields.has('type')) vals.type = 'lead';
  if (doc.country && fields.has('country_id')) {
    const id = await countryId(doc.country).catch(() => null);
    if (id) vals.country_id = id;
  }
  return vals;
};

const findExistingLead = async (marker) => {
  const [lead] = await odooCall('crm.lead', 'search_read', {
    domain: [['name', 'ilike', `[${marker}]`]],
    fields: ['id'],
    limit: 1,
    context: { active_test: false }, // lost / archived leads count too
  });
  return lead?.id || null;
};

/** auth / access / timeout / unavailable / not_configured / validation / unknown */
export const classifyError = (err) => {
  if (err?.code === 'not_configured') return 'not_configured';
  if (err?.network) return /timeout/i.test(String(err.code)) ? 'timeout' : 'unavailable';
  if (err?.status === 401) return 'auth';
  if (err?.status === 403) return 'access';
  if (err?.status >= 500) return 'unavailable';
  if (err?.status >= 400) return 'validation';
  return 'unknown';
};
const TRANSIENT = ['timeout', 'unavailable', 'unknown'];

// Error text for logs and the admin panel: no secrets, no email addresses or phone numbers
const safeError = (err) =>
  redact(String(err?.message || err), [env.odoo.apiKey])
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[number]')
    .slice(0, 500);

// Keeps under_review: sync results never take an enquiry out of the employee's review
const setEnquiryStatus = (status) => ({
  enquiryStatus: { $cond: [{ $eq: ['$enquiryStatus', 'under_review'] }, 'under_review', status] },
});

const claim = (id) => {
  const now = new Date();
  return Message.findOneAndUpdate(
    {
      _id: id,
      $and: [
        { $or: [{ odooId: null }, { odooFilesPending: true }] },
        { $or: [{ odooLeaseUntil: null }, { odooLeaseUntil: { $exists: false } }, { odooLeaseUntil: { $lt: now } }] },
      ],
    },
    { $set: { odooLeaseUntil: new Date(now.getTime() + LEASE_MS), odooLastAttemptAt: now }, $inc: { odooAttempts: 1 } },
    { new: true }
  ).select('+odooFiles');
};

const sendFiles = async (doc, leadId) => {
  const sent = new Set((doc.odooFiles || []).map(String));
  for (const a of doc.attachments || []) {
    if (sent.has(String(a.file))) continue;
    const file = await StoredFile.findById(a.file);
    if (file?.data) {
      await odooCall('ir.attachment', 'create', {
        vals_list: [{ name: a.name || file.filename || 'file', datas: Buffer.from(file.data).toString('base64'), mimetype: file.contentType, res_model: 'crm.lead', res_id: leadId }],
      });
    }
    await Message.updateOne({ _id: doc._id }, { $addToSet: { odooFiles: a.file } });
  }
};

/**
 * Pushes one enquiry to Odoo. Never throws.
 * Returns { ok, outcome: created|linked|failed|skipped, leadId, errorKind }.
 */
export const syncEnquiry = async (id, { trigger = 'auto', admin = null } = {}) => {
  if (!isOdooEnabled()) {
    await Message.updateOne({ _id: id, odooId: null }, [{ $set: setEnquiryStatus('pending_sync') }]);
    return { ok: false, outcome: 'skipped', errorKind: 'not_configured' };
  }
  const doc = await claim(id);
  if (!doc) return { ok: false, outcome: 'skipped', errorKind: 'busy_or_done' }; // being pushed elsewhere, or already done

  const started = Date.now();
  const attempt = doc.odooAttempts;
  let leadId = doc.odooId;
  let outcome = leadId ? 'linked' : 'created';
  try {
    if (!leadId) {
      await Message.updateOne({ _id: doc._id }, [{ $set: setEnquiryStatus('pending_sync') }]);
      // An earlier attempt may have created the lead and lost the response (timeout, crash)
      leadId = attempt > 1 ? await findExistingLead(markerOf(doc)) : null;
      if (leadId) outcome = 'linked';
      else [leadId] = await odooCall('crm.lead', 'create', { vals_list: [await leadValues(doc)] });
      await Message.updateOne({ _id: doc._id }, [
        {
          $set: {
            odooId: leadId,
            odooSyncedAt: new Date(),
            odooFilesPending: (doc.attachments?.length || 0) > 0,
            ...setEnquiryStatus('synced'),
          },
        },
      ]);
    }
    if (doc.attachments?.length) await sendFiles(doc, leadId);
    await Message.updateOne({ _id: doc._id }, { $set: { odooFilesPending: false, odooError: '', odooNextRetryAt: null }, $unset: { odooLeaseUntil: 1 } });
    await EnquirySyncLog.create({ enquiry: doc._id, reference: doc.reference || '', attempt, outcome, trigger, admin, leadId, durationMs: Date.now() - started });
    log(`enquiry ${markerOf(doc)} -> crm.lead #${leadId} (${outcome}, attempt ${attempt})`);
    return { ok: true, outcome, leadId };
  } catch (err) {
    const errorKind = classifyError(err);
    const error = safeError(err);
    const canRetry = attempt < MAX_ATTEMPTS;
    const nextRetryAt = canRetry ? new Date(Date.now() + backoffMs(attempt)) : null;
    // Lead created but an attachment failed: the enquiry stays synced, files are retried
    const leadSaved = Boolean(leadId) && outcome !== 'failed' && (await Message.exists({ _id: doc._id, odooId: leadId }));
    const status = leadSaved ? 'synced' : TRANSIENT.includes(errorKind) && canRetry ? 'pending_sync' : 'sync_failed';
    await Message.updateOne({ _id: doc._id }, [
      { $set: { odooError: `${leadSaved ? 'Attachments: ' : ''}${error}`, odooNextRetryAt: nextRetryAt, ...setEnquiryStatus(status) } },
      { $unset: 'odooLeaseUntil' },
    ]).catch(() => {});
    await EnquirySyncLog.create({
      enquiry: doc._id,
      reference: doc.reference || '',
      attempt,
      outcome: 'failed',
      trigger,
      admin,
      leadId: leadSaved ? leadId : null,
      errorKind,
      error,
      nextRetryAt,
      durationMs: Date.now() - started,
    }).catch(() => {});
    console.error(`[odoo] enquiry ${markerOf(doc)} sync failed (attempt ${attempt}, ${errorKind}): ${error}`);
    return { ok: false, outcome: 'failed', errorKind, leadId: leadSaved ? leadId : null };
  }
};

/** Called right after an enquiry is saved: never throws, never delays the customer's response */
export const queueEnquirySync = (doc) => {
  syncEnquiry(doc._id, { trigger: 'submit' }).catch((err) => console.error('[odoo] enquiry queue failed:', err.message));
};

/** Enquiries whose next retry is due (or never attempted), last 30 days */
export const retryPendingEnquiries = async ({ limit = 50 } = {}) => {
  const now = new Date();
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const due = await Message.find({
    createdAt: { $gte: since },
    odooAttempts: { $lt: MAX_ATTEMPTS },
    $and: [
      { $or: [{ odooId: null }, { odooFilesPending: true }] },
      { $or: [{ odooNextRetryAt: null }, { odooNextRetryAt: { $exists: false } }, { odooNextRetryAt: { $lte: now } }] },
    ],
  })
    .select('_id')
    .sort({ createdAt: 1 })
    .limit(limit);
  let synced = 0;
  for (const { _id } of due) {
    const res = await syncEnquiry(_id, { trigger: 'auto' });
    if (res.ok) synced += 1;
  }
  return { due: due.length, synced };
};
