// Time helpers for appointments. Everything is stored and compared in UTC; wall-clock times
// (Odoo slot hours, labels shown to customers) are converted with the IANA time zone, using
// only Intl (no extra dependency). Odoo datetimes are naive UTC strings "YYYY-MM-DD HH:MM:SS".

const pad = (n) => String(n).padStart(2, '0');

/** Date -> Odoo datetime string (UTC) */
export const toOdoo = (date) => new Date(date).toISOString().slice(0, 19).replace('T', ' ');

/** Odoo datetime string (UTC) -> Date */
export const fromOdoo = (value) => (value ? new Date(`${String(value).replace(' ', 'T')}Z`) : null);

const offsetCache = new Map();
/** Offset of `tz` from UTC in minutes at `date` (e.g. 330 for Asia/Kolkata) */
export const offsetMinutes = (tz, date) => {
  let fmt = offsetCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' });
    offsetCache.set(tz, fmt);
  }
  const name = fmt.formatToParts(date).find((p) => p.type === 'timeZoneName')?.value || 'GMT';
  const m = name.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
};

/** UTC instant of the wall-clock time `hours` (float, e.g. 9.5) on local date y-m-d in `tz` */
export const zonedToUtc = (y, m, d, hours, tz) => {
  const base = Date.UTC(y, m - 1, d) + Math.round(hours * 60) * 60000;
  let guess = base - offsetMinutes(tz, new Date(base)) * 60000;
  guess = base - offsetMinutes(tz, new Date(guess)) * 60000; // settles across offset changes
  return new Date(guess);
};

/** Local calendar parts of `date` in `tz`: { y, m, d, weekday (1 = Monday .. 7 = Sunday), hours } */
export const partsIn = (date, tz) => {
  const local = new Date(date.getTime() + offsetMinutes(tz, date) * 60000);
  const dow = local.getUTCDay();
  return {
    y: local.getUTCFullYear(),
    m: local.getUTCMonth() + 1,
    d: local.getUTCDate(),
    weekday: dow === 0 ? 7 : dow,
    hours: local.getUTCHours() + local.getUTCMinutes() / 60,
  };
};

/** "2026-12-08" (local date in tz) */
export const localDateKey = (date, tz) => {
  const p = partsIn(date, tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
};

/** "10:30" (local time in tz) */
export const localTimeLabel = (date, tz) => {
  const local = new Date(date.getTime() + offsetMinutes(tz, date) * 60000);
  return `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`;
};

/** "Tue, 8 Dec 2026, 10:30 (IST)" style label for emails and the admin panel */
export const formatLocal = (date, tz) =>
  `${new Intl.DateTimeFormat('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(date)} (${tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta' ? 'IST' : tz})`;

/** Local days from `from` to `to` inclusive, as { y, m, d, weekday } */
export const localDays = (from, to, tz) => {
  const out = [];
  const start = partsIn(from, tz);
  let cursor = Date.UTC(start.y, start.m - 1, start.d);
  const endP = partsIn(to, tz);
  const end = Date.UTC(endP.y, endP.m - 1, endP.d);
  while (cursor <= end) {
    const dt = new Date(cursor);
    const dow = dt.getUTCDay();
    out.push({ y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), weekday: dow === 0 ? 7 : dow });
    cursor += 86400000;
  }
  return out;
};

/** Odoo stores India as "Asia/Calcutta"; both names are the same zone */
export const normalizeTz = (tz) => (tz === 'Asia/Calcutta' ? 'Asia/Kolkata' : tz || 'Asia/Kolkata');
