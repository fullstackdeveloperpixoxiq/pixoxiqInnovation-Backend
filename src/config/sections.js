// Admin panel sections a superadmin can grant to an admin account (ticks in Settings > Admin users).
// Each section lists the API paths it opens. Superadmin-only actions (admin users, Odoo connection,
// visiting card edits, newsletter sending, AI provider settings) stay superadmin-only whatever is ticked.
const api = (prefix) => new RegExp(`^/api/${prefix}(/.*)?$`);

export const SECTIONS = [
  { key: 'dashboard', label: 'Dashboard', group: 'Overview', api: [{ method: 'GET', re: /^\/api\/dashboard\/stats$/ }, { method: 'GET', re: /^\/api\/odoo\/status$/ }] },

  { key: 'about', label: 'About Us', group: 'Content', api: [{ re: api('about') }] },
  { key: 'process', label: 'Our Process (home page steps)', group: 'Content', api: [{ re: api('process') }] },
  { key: 'testimonials', label: 'Testimonials (client reviews, review link)', group: 'Content', api: [{ re: api('testimonials') }] },
  { key: 'services', label: 'Services', group: 'Content', api: [{ re: api('services') }] },
  { key: 'certificates', label: 'Company Certifications', group: 'Content', api: [{ re: api('certificates') }, { re: api('certificate-images') }] },
  { key: 'vacancies', label: 'Vacancies', group: 'Content', api: [{ re: api('vacancies') }] },
  { key: 'visitingCard', label: 'Visiting Card', group: 'Content', api: [{ re: api('visiting-card') }, { re: api('employees') }] },
  { key: 'announcements', label: 'Announcements & Newsletter', group: 'Content', api: [{ re: api('announcements') }, { re: api('newsletter') }] },

  { key: 'messages', label: 'Messages', group: 'Inbox', api: [{ re: api('messages') }] },
  { key: 'salesEnquiries', label: 'Sales Enquiries', group: 'Inbox', api: [{ re: api('sales-enquiries') }] },
  { key: 'products', label: 'Products', group: 'Inbox', api: [{ re: api('products') }] },
  { key: 'consultations', label: 'Consultations', group: 'Inbox', api: [{ re: api('appointments') }] },
  { key: 'applications', label: 'Applications', group: 'Inbox', api: [{ re: api('applications') }] },
  { key: 'production', label: 'Production', group: 'Inbox', api: [{ re: api('production') }] },
  // Biometric consent and enrolment: its own tick, never part of another section
  { key: 'faceLogin', label: 'Kiosk Face Login (employee consent and face enrolment)', group: 'Inbox', api: [{ re: api('face-access') }] },
  { key: 'users', label: 'Registered Users', group: 'Inbox', api: [{ re: api('users') }] },
  { key: 'cookieConsents', label: 'Cookie Consents', group: 'Inbox', api: [{ re: api('cookie-consents') }] },
  { key: 'warranty', label: 'Warranty (dispatched serial numbers, warranty periods)', group: 'Inbox', api: [{ re: api('warranty') }] },
  { key: 'idCards', label: 'ID Cards (print employee ID cards, set active or inactive)', group: 'Inbox', api: [{ re: api('id-cards') }] },

  {
    key: 'assistant',
    label: 'AI Assistant (overview, knowledge, conversations, usage, settings)',
    group: 'AI Assistant',
    api: [{ re: /^\/api\/ai(?!\/(job-queries|general-queries)(\/|$))(\/.*)?$/ }],
  },
  // Job Queries also reads vacancy names for its filter
  { key: 'jobQueries', label: 'Job Queries', group: 'AI Assistant', api: [{ re: api('ai/job-queries') }, { method: 'GET', re: /^\/api\/vacancies$/ }] },
  { key: 'generalQueries', label: 'General Queries', group: 'AI Assistant', api: [{ re: api('ai/general-queries') }] },

  { key: 'warehouse', label: 'Warehouse Portal (Odoo stock, transfers, locations)', group: 'Portals', api: [{ method: 'GET', re: api('warehouse') }] },
  { key: 'productionPortal', label: 'Production Portal (Odoo manufacturing orders, work orders, work centres)', group: 'Portals', api: [{ method: 'GET', re: api('manufacturing') }] },
  { key: 'developerPortal', label: 'Developer Portal (Odoo projects, tasks, timesheets)', group: 'Portals', api: [{ method: 'GET', re: api('development') }] },
  { key: 'accountsPortal', label: 'Accounts Portal (Odoo invoices, bills, payments, bank)', group: 'Portals', api: [{ method: 'GET', re: api('accounting') }] },
  { key: 'qcPortal', label: 'QC Portal (Odoo quality checks, alerts, control points)', group: 'Portals', api: [{ method: 'GET', re: api('quality') }] },
  { key: 'hrPortal', label: 'HR Portal (Odoo employees, departments, dashboard)', group: 'Portals', api: [{ method: 'GET', re: api('hr') }] },
  // Both open the same API; modules/warrantyUnits keeps creating IDs and corrections to the second one
  { key: 'warrantyPortal', label: 'Warranty Portal (check an ID, start its warranty at the sale)', group: 'Portals', api: [{ re: api('warranty-units') }] },
  { key: 'warrantyIds', label: 'Warranty Portal manager (create and print IDs, dispatch, correct sale dates)', group: 'Portals', api: [{ re: api('warranty-units') }] },
];

export const SECTION_KEYS = SECTIONS.map((s) => s.key);

// Every signed-in account can read and update its own profile and password
const ALWAYS = [
  { method: 'GET', re: /^\/api\/auth\/me$/ },
  { method: 'PATCH', re: /^\/api\/auth\/me(\/password)?$/ },
  { method: 'GET', re: /^\/api\/auth\/sections$/ },
  // The bell: the controller returns only activity of the account's own sections
  { method: 'GET', re: /^\/api\/notifications$/ },
  { method: 'POST', re: /^\/api\/notifications\/seen$/ },
];

const matches = (rules, method, path) => rules.some((r) => (!r.method || r.method === method) && r.re.test(path));

export const requestPath = (req) => req.originalUrl.split('?')[0].replace(/\/+$/, '') || '/';

// True when the account's ticked sections (or the always-open account routes) cover this request
export const sectionAllows = (permissions, req) => {
  const path = requestPath(req);
  if (matches(ALWAYS, req.method, path)) return true;
  return SECTIONS.some((s) => permissions.includes(s.key) && matches(s.api, req.method, path));
};

export const cleanPermissions = (value) =>
  Array.isArray(value) ? [...new Set(value.filter((k) => SECTION_KEYS.includes(k)))] : [];

// Public description for the admin panel's tick boxes (no regexes)
export const sectionCatalog = () => SECTIONS.map(({ key, label, group }) => ({ key, label, group }));
