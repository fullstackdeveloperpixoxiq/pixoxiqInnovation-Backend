import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { isOdooEnabled } from '../../services/odoo.js';
import { modelFields, pick, firstField, m2o, hrCall as odoo, cached, odooDate } from '../hr/hrOdoo.js';

// Accounts portal API (pixoxiq.com/department/accounts). Read only, live from Odoo Invoicing / Accounting.
// Nothing is copied into MongoDB and no sample data is ever returned. Amounts are in the company currency
// (the *_signed fields), so refunds and bills carry Odoo's own signs and totals add up correctly.

const CUSTOMER_TYPES = ['out_invoice', 'out_refund'];
const VENDOR_TYPES = ['in_invoice', 'in_refund'];
const UNPAID = ['not_paid', 'partial'];

const requireAccounting = async () => {
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected');
  const fields = await modelFields('account.move');
  if (!fields) throw ApiError.notFound('The Odoo Invoicing / Accounting app is not installed');
  return fields;
};

const page = (req, max = 100) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), max);
  const pageNo = Math.max(Number(req.query.page) || 1, 1);
  return { limit, pageNo, offset: (pageNo - 1) * limit };
};
const paginate = (pageNo, limit, total) => ({ page: pageNo, limit, total, pages: Math.max(Math.ceil(total / limit), 1) });
const searchTerm = (req) => String(req.query.search || '').trim().slice(0, 80);
const today = () => odooDate(new Date());
const round = (n) => Math.round((n || 0) * 100) / 100;

// Company-currency amounts; older versions without *_signed fall back to the document amounts
const amountNames = (f) => ({
  total: firstField(f, ['amount_total_signed', 'amount_total']),
  residual: firstField(f, ['amount_residual_signed', 'amount_residual']),
  untaxed: firstField(f, ['amount_untaxed_signed', 'amount_untaxed']),
});
const MOVE_FIELDS = (f) => {
  const a = amountNames(f);
  return pick(f, ['name', 'move_type', 'partner_id', 'invoice_date', 'invoice_date_due', 'date', 'state', 'payment_state', 'ref', 'invoice_origin', 'invoice_user_id', 'company_currency_id', 'currency_id', 'amount_total', a.total, a.residual, a.untaxed].filter(Boolean));
};

// Customer documents count positive, vendor documents negative in *_signed: shown as positive amounts here
const sideSign = (type) => (VENDOR_TYPES.includes(type) ? -1 : 1);

const moveRow = (f) => {
  const a = amountNames(f);
  return (m) => {
    const sign = a.total === 'amount_total_signed' ? sideSign(m.move_type) : m.move_type?.endsWith('refund') ? -1 : 1;
    const residual = (m[a.residual] ?? 0) * sign;
    const open = m.state === 'posted' && UNPAID.includes(m.payment_state);
    return {
      id: m.id,
      number: m.name && m.name !== '/' ? m.name : 'Draft',
      type: m.move_type,
      partner: m2o(m.partner_id),
      date: m.invoice_date || m.date || null,
      due: m.invoice_date_due || null,
      state: m.state,
      paymentState: m.payment_state || null,
      reference: m.ref || '',
      origin: m.invoice_origin || '',
      salesperson: m2o(m.invoice_user_id),
      total: round((m[a.total] ?? 0) * sign),
      residual: round(residual),
      untaxed: a.untaxed ? round((m[a.untaxed] ?? 0) * sign) : null,
      // Amount in the invoice's own currency when it differs from the company currency
      foreign: m.currency_id && m.company_currency_id && m.currency_id[0] !== m.company_currency_id[0] ? { amount: m.amount_total, currency: m.currency_id[1] } : null,
      overdue: open && m.invoice_date_due ? String(m.invoice_date_due) < today() : false,
    };
  };
};

const companyCurrency = async () =>
  cached('accounting:currency', 60 * 60_000, async () => {
    const [c] = await odoo('res.company', 'search_read', { domain: [], fields: ['currency_id'], limit: 1 });
    return c?.currency_id?.[1] || 'INR';
  });

// ---------- Dashboard ----------

const AGE_BUCKETS = [
  { key: 'current', label: 'Not due', max: 0 },
  { key: 'd30', label: '1–30 days', max: 30 },
  { key: 'd60', label: '31–60 days', max: 60 },
  { key: 'd90', label: '61–90 days', max: 90 },
  { key: 'older', label: '90+ days', max: Infinity },
];
const ageing = (rows) => {
  const out = AGE_BUCKETS.map((b) => ({ key: b.key, label: b.label, amount: 0, count: 0 }));
  const now = new Date(`${today()}T00:00:00Z`).getTime();
  for (const r of rows) {
    const days = r.due ? Math.floor((now - new Date(`${String(r.due).slice(0, 10)}T00:00:00Z`).getTime()) / 86400000) : 0;
    const i = AGE_BUCKETS.findIndex((b) => days <= b.max);
    out[i].amount = round(out[i].amount + r.residual);
    out[i].count += 1;
  }
  return out;
};

const sideSummary = (rows) => ({
  open: round(rows.reduce((s, r) => s + r.residual, 0)),
  openCount: rows.length,
  overdue: round(rows.filter((r) => r.overdue).reduce((s, r) => s + r.residual, 0)),
  overdueCount: rows.filter((r) => r.overdue).length,
});

export const getDashboard = asyncHandler(async (req, res) => {
  const f = await requireAccounting();
  const data = await cached('accounting:dashboard', 60_000, async () => {
    const toRow = moveRow(f);
    const fields = MOVE_FIELDS(f);
    const currency = await companyCurrency();

    // Everything still to collect / to pay (posted, not fully paid)
    const openCustomer = (await odoo('account.move', 'search_read', {
      domain: [['move_type', 'in', CUSTOMER_TYPES], ['state', '=', 'posted'], ['payment_state', 'in', UNPAID]],
      fields,
      order: 'invoice_date_due asc',
    })).map(toRow);
    const openVendor = (await odoo('account.move', 'search_read', {
      domain: [['move_type', 'in', VENDOR_TYPES], ['state', '=', 'posted'], ['payment_state', 'in', UNPAID]],
      fields,
      order: 'invoice_date_due asc',
    })).map(toRow);

    // Invoiced and billed per month, last 6 months including this one
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
    const posted = (await odoo('account.move', 'search_read', {
      domain: [['move_type', 'in', [...CUSTOMER_TYPES, ...VENDOR_TYPES]], ['state', '=', 'posted'], ['invoice_date', '>=', odooDate(from)]],
      fields: pick(f, ['move_type', 'invoice_date', amountNames(f).total, amountNames(f).untaxed].filter(Boolean)),
    })).map(toRow);
    const months = [];
    for (let i = 0; i < 6; i += 1) {
      const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + i, 1));
      months.push({ month: d.toISOString().slice(0, 7), invoiced: 0, billed: 0 });
    }
    const monthIndex = Object.fromEntries(months.map((m, i) => [m.month, i]));
    for (const r of posted) {
      const i = monthIndex[String(r.date).slice(0, 7)];
      if (i === undefined) continue;
      const value = r.untaxed ?? r.total;
      if (CUSTOMER_TYPES.includes(r.type)) months[i].invoiced = round(months[i].invoiced + value);
      else months[i].billed = round(months[i].billed + value);
    }
    const thisMonth = months[months.length - 1];

    // Bank and cash balances (account.account current_balance, Odoo 16+)
    const journals = await odoo('account.journal', 'search_read', { domain: [['type', 'in', ['bank', 'cash']]], fields: ['name', 'type', 'default_account_id'], order: 'sequence asc, name asc' });
    const accFields = await modelFields('account.account');
    let balances = null;
    if (accFields?.has('current_balance')) {
      const ids = journals.map((j) => j.default_account_id?.[0]).filter(Boolean);
      const accounts = ids.length ? await odoo('account.account', 'search_read', { domain: [['id', 'in', ids]], fields: ['current_balance'] }) : [];
      const byId = Object.fromEntries(accounts.map((a) => [a.id, a.current_balance]));
      balances = journals.map((j) => ({ id: j.id, name: j.name, type: j.type, balance: round(byId[j.default_account_id?.[0]] ?? 0) }));
    }

    // Who owes the most
    const byPartner = {};
    for (const r of openCustomer) {
      if (!r.partner) continue;
      const p = (byPartner[r.partner.id] ||= { id: r.partner.id, name: r.partner.name, due: 0, overdue: 0, invoices: 0 });
      p.due = round(p.due + r.residual);
      if (r.overdue) p.overdue = round(p.overdue + r.residual);
      p.invoices += 1;
    }

    // Latest payments
    const payFields = await modelFields('account.payment');
    const payments = payFields
      ? (await odoo('account.payment', 'search_read', {
          domain: [['state', 'not in', ['draft', 'cancel', 'canceled', 'rejected']]],
          fields: pick(payFields, ['name', 'date', 'partner_id', 'amount', 'amount_company_currency_signed', 'payment_type', 'journal_id', 'state', 'currency_id']),
          order: 'date desc, id desc',
          limit: 8,
        })).map(paymentRow)
      : null;

    const drafts = await odoo('account.move', 'search_count', { domain: [['move_type', 'in', [...CUSTOMER_TYPES, ...VENDOR_TYPES]], ['state', '=', 'draft']] });

    return {
      currency,
      receivable: { ...sideSummary(openCustomer), ageing: ageing(openCustomer) },
      payable: { ...sideSummary(openVendor), ageing: ageing(openVendor) },
      thisMonth: { invoiced: thisMonth.invoiced, billed: thisMonth.billed },
      months,
      balances,
      drafts,
      topCustomers: Object.values(byPartner).sort((a, b) => b.due - a.due).slice(0, 8),
      overdueInvoices: openCustomer.filter((r) => r.overdue).slice(0, 8),
      billsDueSoon: openVendor.filter((r) => !r.overdue).slice(0, 8),
      payments,
    };
  });
  res.json({ success: true, data });
});

// ---------- Invoices and bills ----------

export const listMoves = asyncHandler(async (req, res) => {
  const f = await requireAccounting();
  const { limit, pageNo, offset } = page(req);
  const vendor = req.query.side === 'vendor';
  const types = vendor ? VENDOR_TYPES : CUSTOMER_TYPES;
  const domain = [['move_type', 'in', req.query.refunds === '1' ? [types[1]] : req.query.refunds === '0' ? [types[0]] : types]];
  switch (req.query.status) {
    case 'overdue': domain.push(['state', '=', 'posted'], ['payment_state', 'in', UNPAID], ['invoice_date_due', '<', today()]); break;
    case 'paid': domain.push(['state', '=', 'posted'], ['payment_state', 'in', ['paid', 'in_payment', 'reversed']]); break;
    case 'draft': domain.push(['state', '=', 'draft']); break;
    case 'cancel': domain.push(['state', '=', 'cancel']); break;
    case 'all': break;
    default: domain.push(['state', '=', 'posted'], ['payment_state', 'in', UNPAID]); // open
  }
  if (req.query.partner) domain.push(['partner_id', '=', Number(req.query.partner)]);
  const term = searchTerm(req);
  if (term) domain.push('|', '|', '|', ['name', 'ilike', term], ['partner_id.name', 'ilike', term], ['ref', 'ilike', term], ['invoice_origin', 'ilike', term]);
  const order = req.query.status === 'paid' || req.query.status === 'all' ? 'invoice_date desc, id desc' : 'invoice_date_due asc, id asc';

  const total = await odoo('account.move', 'search_count', { domain });
  const rows = await odoo('account.move', 'search_read', { domain, fields: MOVE_FIELDS(f), order, limit, offset });
  res.json({ success: true, data: rows.map(moveRow(f)), pagination: paginate(pageNo, limit, total), currency: await companyCurrency() });
});

export const getMove = asyncHandler(async (req, res) => {
  const f = await requireAccounting();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Invoice not found');
  const [m] = await odoo('account.move', 'search_read', {
    domain: [['id', '=', id], ['move_type', 'in', [...CUSTOMER_TYPES, ...VENDOR_TYPES]]],
    fields: [...MOVE_FIELDS(f), ...pick(f, ['invoice_line_ids', 'amount_tax', 'amount_untaxed', 'amount_residual', 'narration', 'invoice_payment_term_id'])],
    limit: 1,
  });
  if (!m) throw ApiError.notFound('Invoice not found');

  const lineFields = await modelFields('account.move.line');
  const lines = m.invoice_line_ids?.length
    ? await odoo('account.move.line', 'search_read', {
        domain: [['id', 'in', m.invoice_line_ids]],
        fields: pick(lineFields, ['name', 'product_id', 'quantity', 'price_unit', 'discount', 'price_subtotal', 'price_total', 'tax_ids', 'display_type', 'product_uom_id']),
        order: 'sequence asc, id asc',
      })
    : [];
  const taxIds = [...new Set(lines.flatMap((l) => l.tax_ids || []))];
  const taxes = taxIds.length ? await odoo('account.tax', 'search_read', { domain: [['id', 'in', taxIds]], fields: ['name'] }) : [];
  const taxName = Object.fromEntries(taxes.map((t) => [t.id, t.name]));

  res.json({
    success: true,
    data: {
      ...moveRow(f)(m),
      currencyCode: m.currency_id?.[1] || (await companyCurrency()),
      amountUntaxed: m.amount_untaxed ?? null,
      amountTax: m.amount_tax ?? null,
      amountTotal: m.amount_total ?? null,
      amountResidual: m.amount_residual ?? null,
      paymentTerm: m2o(m.invoice_payment_term_id),
      note: typeof m.narration === 'string' ? m.narration.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '',
      lines: lines.map((l) => ({
        id: l.id,
        // Section and note lines carry only a label
        kind: l.display_type === 'line_section' ? 'section' : l.display_type === 'line_note' ? 'note' : 'product',
        label: l.name || '',
        product: m2o(l.product_id),
        quantity: l.quantity ?? null,
        uom: m2o(l.product_uom_id),
        priceUnit: l.price_unit ?? null,
        discount: l.discount || 0,
        subtotal: l.price_subtotal ?? null,
        total: l.price_total ?? null,
        taxes: (l.tax_ids || []).map((t) => taxName[t]).filter(Boolean),
      })),
    },
  });
});

// ---------- Payments ----------

const paymentRow = (p) => ({
  id: p.id,
  reference: p.name && p.name !== '/' ? p.name : 'Draft',
  date: p.date || null,
  partner: m2o(p.partner_id),
  direction: p.payment_type === 'outbound' ? 'out' : 'in',
  amount: round(p.amount_company_currency_signed !== undefined ? Math.abs(p.amount_company_currency_signed) : p.amount),
  foreign: p.currency_id && p.amount_company_currency_signed !== undefined && Math.abs(p.amount_company_currency_signed) !== p.amount ? { amount: p.amount, currency: p.currency_id[1] } : null,
  journal: m2o(p.journal_id),
  state: p.state,
});

export const listPayments = asyncHandler(async (req, res) => {
  await requireAccounting();
  const payFields = await modelFields('account.payment');
  if (!payFields) throw ApiError.notFound('Payments are not available in this Odoo');
  const { limit, pageNo, offset } = page(req);
  const domain = [];
  if (req.query.direction === 'in') domain.push(['payment_type', '=', 'inbound']);
  if (req.query.direction === 'out') domain.push(['payment_type', '=', 'outbound']);
  if (req.query.status === 'draft') domain.push(['state', '=', 'draft']);
  else if (req.query.status !== 'all') domain.push(['state', 'not in', ['draft', 'cancel', 'canceled', 'rejected']]);
  const term = searchTerm(req);
  if (term) domain.push('|', ['name', 'ilike', term], ['partner_id.name', 'ilike', term]);

  const total = await odoo('account.payment', 'search_count', { domain });
  const rows = await odoo('account.payment', 'search_read', {
    domain,
    fields: pick(payFields, ['name', 'date', 'partner_id', 'amount', 'amount_company_currency_signed', 'payment_type', 'journal_id', 'state', 'currency_id']),
    order: 'date desc, id desc',
    limit,
    offset,
  });
  res.json({ success: true, data: rows.map(paymentRow), pagination: paginate(pageNo, limit, total), currency: await companyCurrency() });
});
