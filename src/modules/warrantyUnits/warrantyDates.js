import { randomInt } from 'node:crypto';
import { localDateKey } from '../../services/appointmentTime.js';

// Warranty dates are calendar dates in India, as "YYYY-MM-DD" text
const TZ = 'Asia/Kolkata';
const DAY = 86400000;

export const today = (now = new Date()) => localDateKey(now, TZ);

const toUtc = (key) => new Date(`${key}T00:00:00Z`);
const toKey = (date) => date.toISOString().slice(0, 10);

/** True for a real calendar date in "YYYY-MM-DD" form (rejects 2026-02-30) */
export const isDateKey = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = toUtc(value);
  return !Number.isNaN(d.getTime()) && toKey(d) === value;
};

/** Last day covered: 24 Dec 2026 + 6 months = 24 Jun 2027; 31 Aug + 6 months = the last day of February */
export const warrantyEndFor = (saleDate, { period, unit }) => {
  const d = toUtc(saleDate);
  if (unit === 'days') return toKey(new Date(d.getTime() + period * DAY));
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + period * (unit === 'years' ? 12 : 1));
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return toKey(d);
};

export const STATUSES = ['not_started', 'in', 'out'];

export const statusOf = (unit, day = today()) => {
  if (!unit.saleDate) return 'not_started';
  return unit.warrantyEnd >= day ? 'in' : 'out';
};

/** Mongo filter matching statusOf */
export const statusFilter = (status, day = today()) => {
  if (status === 'not_started') return { saleDate: null };
  if (status === 'in') return { warrantyEnd: { $gte: day } };
  if (status === 'out') return { warrantyEnd: { $ne: null, $lt: day } };
  return {};
};

export const daysLeft = (unit, day = today()) =>
  unit.warrantyEnd ? Math.round((toUtc(unit.warrantyEnd) - toUtc(day)) / DAY) : null;

// ---------- IDs ----------

// No 0/O, 1/I/L: the ID is also typed by hand. Random, so nobody can guess the next one.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const PREFIX = 'PX';

const format = (body) => `${PREFIX}-${body.slice(0, 4)}-${body.slice(4)}`;

export const newCode = () => format(Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''));

/** Reads an ID however it was entered: "px 7k4m 92qd", "7K4M92QD" or the whole QR link. Null when it is not one. */
export const parseCode = (value) => {
  const last = String(value ?? '').trim().split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop();
  let body = last.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (body.length === PREFIX.length + 8 && body.startsWith(PREFIX)) body = body.slice(PREFIX.length);
  return body.length === 8 ? format(body) : null;
};
