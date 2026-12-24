import jwt from 'jsonwebtoken';
import env from '../config/env.js';
import Admin from '../models/Admin.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import { sectionAllows } from '../config/sections.js';

// Accounts with ticked sections (Settings > Admin users). Superadmins always have full access.
export const usesPermissions = (admin) => admin.role !== 'superadmin' && Array.isArray(admin.permissions);

const SALES_ALLOWED = [/^\/api\/auth\/me(\/|\?|$)/, /^\/api\/sales-enquiries(\/|\?|$)/, /^\/api\/notifications(\/|\?|$)/];
// Production managers: their profile, the production (shop floor) API and the production portal (Odoo, read only)
const PRODUCTION_ALLOWED = [/^\/api\/auth\/me(\/|\?|$)/, /^\/api\/production(\/|\?|$)/, /^\/api\/manufacturing(\/|\?|$)/, /^\/api\/notifications(\/|\?|$)/];

export const protect = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) throw ApiError.unauthorized('Please log in to continue');

  const decoded = jwt.verify(token, env.jwtSecret);
  const admin = await Admin.findById(decoded.id);
  if (!admin || !admin.isActive) throw ApiError.unauthorized('Account not found or disabled');

  // Invalidate tokens issued before the last password change
  if (admin.passwordChangedAt && decoded.iat * 1000 < admin.passwordChangedAt.getTime() - 1000) {
    throw ApiError.unauthorized('Password changed, please log in again');
  }

  // Accounts with ticked sections: only the API paths of those sections (config/sections.js)
  if (usesPermissions(admin)) {
    if (!sectionAllows(admin.permissions, req)) throw ApiError.forbidden('Your account has no access to this section');
    // Lets role checks deeper in the routes accept the account (superadmin-only actions excluded)
    req.sectionAccess = true;
    req.admin = admin;
    return next();
  }

  // Older accounts without ticked sections keep the built-in role rules below.
  // HR accounts: Job Queries, Consultations and the HR portal (and their own profile); enforced here
  // for every protected route, so hiding menu items in the admin panel is not the only barrier
  if (admin.role === 'hr' && !hrAllowed(req)) throw ApiError.forbidden('Your HR account has no access to this section');
  // Sales users only reach the sales portal API: their own profile and client enquiries
  if (admin.role === 'sales' && !SALES_ALLOWED.some((re) => re.test(req.originalUrl))) {
    throw ApiError.forbidden('Sales accounts can only use the sales portal');
  }

  if (admin.role === 'production' && !PRODUCTION_ALLOWED.some((re) => re.test(req.originalUrl))) {
    throw ApiError.forbidden('Production accounts can only use the production dashboard');
  }

  req.admin = admin;
  next();
});

const HR_ROUTES = [
  // The bell (only job queries and consultations for HR)
  { method: 'GET', re: /^\/api\/notifications$/ },
  { method: 'POST', re: /^\/api\/notifications\/seen$/ },
  { method: 'GET', re: /^\/api\/auth\/me$/ },
  { method: 'PATCH', re: /^\/api\/auth\/me(\/password)?$/ },
  { method: '*', re: /^\/api\/ai\/job-queries(\/.*)?$/ },
  // Consultation bookings (HR manages them; actions checked again in appointmentRoutes)
  { method: '*', re: /^\/api\/appointments(\/.*)?$/ },
  // Kiosk face login: consent and enrolment (checked again in faceAccessRoutes)
  { method: '*', re: /^\/api\/face-access(\/.*)?$/ },
  // Vacancy names for the Job Queries filter (read only)
  { method: 'GET', re: /^\/api\/vacancies\/?$/ },
  // HR portal (read only in phase 1)
  { method: 'GET', re: /^\/api\/hr(\/.*)?$/ },
];
const hrAllowed = (req) => {
  const path = req.originalUrl.split('?')[0].replace(/\/+$/, '') || '/';
  return HR_ROUTES.some((r) => (r.method === '*' || r.method === req.method) && r.re.test(path));
};

// Role check inside routes. An account whose ticked sections already opened this path passes too,
// except for superadmin-only actions, which no tick can open.
export const authorize = (...roles) => (req, res, next) => {
  const sectionOk = req.sectionAccess && roles.some((r) => r !== 'superadmin');
  if (!sectionOk && !roles.includes(req.admin.role)) return next(ApiError.forbidden('You do not have permission for this action'));
  next();
};
