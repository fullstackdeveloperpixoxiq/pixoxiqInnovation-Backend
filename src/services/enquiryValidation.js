import crypto from 'crypto';

// Server-side validation and sanitising of website enquiries. The website validates too, but
// nothing here relies on that.

export const LIMITS = {
  name: 100,
  company: 120,
  email: 254,
  country: 80,
  interest: 120,
  message: 5000,
  messageMin: 10,
};

// Control characters (except tab / newline) and zero-width / bidi override characters
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩﻿]/g;

/** Single-line text: no control characters, no tags, collapsed whitespace */
export const cleanLine = (value) =>
  String(value ?? '')
    .normalize('NFC')
    .replace(CONTROL, '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Multi-line text: line breaks kept (at most two in a row), no control characters or tags */
export const cleanText = (value) =>
  String(value ?? '')
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL, '')
    .replace(/<[^>]*>/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// Practical email check: one @, a dot in the domain, no spaces, sane lengths
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const NAME = /^[\p{L}\p{M}][\p{L}\p{M}\s.'’-]*$/u;
const COUNTRY = /^[\p{L}\p{M}][\p{L}\p{M}\s.,'’()-]*$/u;

/** Phone: digits with an optional leading +, 7-15 digits (E.164), formatting characters removed */
export const normalizePhone = (value) => {
  const raw = cleanLine(value);
  if (!/^\+?[0-9\s().-]+$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return `${raw.startsWith('+') ? '+' : ''}${digits}`;
};

/**
 * Validates an enquiry body. Returns { data } with cleaned values or { errors } keyed by field.
 * `phone` falls back to `whatsapp` so the previous version of the website keeps working.
 */
export const validateEnquiry = (body = {}) => {
  const errors = {};
  const name = cleanLine(body.name);
  const company = cleanLine(body.company);
  const email = cleanLine(body.email).toLowerCase();
  const country = cleanLine(body.country);
  const interest = cleanLine(body.interest);
  const message = cleanText(body.message);
  const phoneInput = body.phone ?? body.whatsapp;

  if (!name) errors.name = 'Name is required';
  else if (name.length < 2 || name.length > LIMITS.name || !NAME.test(name)) errors.name = 'Enter a valid name';

  if (company.length > LIMITS.company) errors.company = `Company name must be at most ${LIMITS.company} characters`;

  if (!email) errors.email = 'Email is required';
  else if (email.length > LIMITS.email || !EMAIL.test(email)) errors.email = 'Enter a valid email address';

  let phone = '';
  if (!cleanLine(phoneInput)) errors.phone = 'Phone number is required';
  else {
    phone = normalizePhone(phoneInput);
    if (!phone) errors.phone = 'Enter a valid phone number (7-15 digits, optional +country code)';
  }

  if (!country) errors.country = 'Country or location is required';
  else if (country.length < 2 || country.length > LIMITS.country || !COUNTRY.test(country)) errors.country = 'Enter a valid country or location';

  if (!interest) errors.interest = 'Select the product or service you are interested in';
  else if (interest.length > LIMITS.interest) errors.interest = `Must be at most ${LIMITS.interest} characters`;

  if (!message) errors.message = 'Enquiry description is required';
  else if (message.length < LIMITS.messageMin) errors.message = `Please describe your enquiry (at least ${LIMITS.messageMin} characters)`;
  else if (message.length > LIMITS.message) errors.message = `Enquiry description must be at most ${LIMITS.message} characters`;

  if (Object.keys(errors).length) return { errors };
  return { data: { name, company, email, phone, country, interest, message } };
};

/** Idempotency-Key header: 16-100 characters of [A-Za-z0-9_-] (a UUID fits) */
export const validIdempotencyKey = (value) => (typeof value === 'string' && /^[A-Za-z0-9_-]{16,100}$/.test(value) ? value : null);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Hash of what makes two submissions "the same enquiry" (attachments by content) */
export const payloadHash = (data, files = []) =>
  sha256(
    JSON.stringify([
      data.email,
      data.name.toLowerCase(),
      data.phone,
      data.interest.toLowerCase(),
      data.message.toLowerCase(),
      files.map((f) => sha256(f.buffer)).sort(),
    ])
  );

export const hashToken = (token) => sha256(String(token));

// Crockford base32 without I, L, O, U: easy to read out on the phone
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Customer-facing reference, e.g. PXQ-261205-7KD2QX (date in UTC + 30 random bits) */
export const newReference = (date = new Date()) => {
  const ymd = date.toISOString().slice(2, 10).replace(/-/g, '');
  const bytes = crypto.randomBytes(6);
  const code = Array.from(bytes, (b) => ALPHABET[b % 32]).join('');
  return `PXQ-${ymd}-${code}`;
};

export const REFERENCE_PATTERN = /^PXQ-\d{6}-[0-9A-HJKMNP-TV-Z]{6}$/;
