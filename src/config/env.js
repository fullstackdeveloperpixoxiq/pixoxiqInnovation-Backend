import dotenv from 'dotenv';

dotenv.config();

const required = ['MONGO_URI', 'JWT_SECRET'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`❌ Missing required env variables: ${missing.join(', ')}. Copy .env.example to .env`);
  process.exit(1);
}

const port = Number(process.env.PORT) || 5000;

const env = {
  port,
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  mongoUri: process.env.MONGO_URI,
  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  // Deployed admin panel is always allowed; CLIENT_URLS adds more (comma-separated)
  clientUrls: [
    ...new Set(
      ['https://pixoxiqinnovation-adminpanel.onrender.com', ...(process.env.CLIENT_URLS || 'http://localhost:5173').split(',')]
        .map((url) => url.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    ),
  ],
  apiPublicUrl: (process.env.API_PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, ''),
  // AI assistant. There is deliberately NO default AI provider or model here: both are chosen
  // by a superadmin in the admin panel and stored (API keys encrypted) in the database.
  ai: {
    // 32-byte key (64 hex chars or base64) used to encrypt provider API keys at rest.
    // AI configuration cannot be saved until this is set.
    encryptionKey: process.env.AI_ENCRYPTION_KEY || '',
    // Per-IP limits for the public chat endpoints
    chatRequestsPerMinute: Number(process.env.CHAT_RATE_LIMIT_PER_MINUTE) || 12,
    // Per-visitor/user burst limit on the same endpoints (catches many identities behind one IP
    // and one identity spread over many IPs)
    chatIdentityRequestsPerMinute: Number(process.env.CHAT_IDENTITY_RATE_LIMIT_PER_MINUTE) || 8,
    // Email verification codes for job enquiries in the assistant (minutes until a code expires)
    chatOtpRequestsPer15Min: Number(process.env.CHAT_OTP_REQUESTS_PER_15_MIN) || 15,
    chatOtpTtlMinutes: Math.min(Math.max(Number(process.env.CHAT_OTP_TTL_MINUTES) || 10, 2), 60),
    sessionsPerHour: Number(process.env.CHAT_SESSIONS_PER_HOUR) || 30,
    // Timeout for a single provider request (ms)
    providerTimeoutMs: Number(process.env.AI_PROVIDER_TIMEOUT_MS) || 90000,
    // Max upload size for knowledge base documents (MB)
    maxDocumentMb: Number(process.env.KNOWLEDGE_MAX_FILE_MB) || 10,
  },
  // Odoo integration (vacancies, contact leads, job applicants). Off until URL, DB and key are set.
  odoo: {
    // Only the origin is used, so a pasted browser address like https://x.odoo.com/odoo/... still works
    url: (() => {
      const raw = (process.env.ODOO_URL || '').trim();
      if (!raw) return '';
      try {
        return new URL(raw).origin;
      } catch {
        return raw.replace(/\/+$/, '');
      }
    })(),
    db: (process.env.ODOO_DB || '').trim(),
    apiKey: (process.env.ODOO_API_KEY || '').trim(),
    // Only needed for Odoo versions older than 19 (no JSON-2 API): the API user's login email
    username: (process.env.ODOO_USERNAME || '').trim(),
    syncMinutes: Math.max(Number(process.env.ODOO_SYNC_MINUTES) || 10, 1),
    // Per-request timeout and the base delay between network retries (ms)
    timeoutMs: Math.max(Number(process.env.ODOO_TIMEOUT_MS) || 20000, 100),
    retryDelayMs: Math.max(Number(process.env.ODOO_RETRY_DELAY_MS) || 2000, 0),
  },
  // Shop floor kiosk: factory time zone (hourly slots and daily totals)
  production: {
    timeZone: process.env.PRODUCTION_TIME_ZONE || 'Asia/Kolkata',
  },
  // Kiosk face login. Raising a value makes sign-in stricter. Chosen on the public LFW benchmark
  // (28 enrolled people): no stranger accepted, about 94% of enrolled people recognised first time.
  face: {
    threshold: Number(process.env.FACE_MATCH_THRESHOLD) || 0.5,
    // The best match must beat the second best by this much
    margin: Number(process.env.FACE_MATCH_MARGIN) || 0.1,
    liveness: Number(process.env.FACE_LIVENESS_THRESHOLD) || 0.7,
    // While Odoo is unreachable, accept employees it confirmed at most this long ago
    odooGraceMinutes: Number(process.env.FACE_ODOO_GRACE_MINUTES) || 60,
    // Recognition service on the factory network (face-service/README.md); empty = recognise here
    serviceUrl: (process.env.FACE_SERVICE_URL || '').trim().replace(/\/+$/, ''),
    serviceKey: (process.env.FACE_SERVICE_KEY || '').trim(),
  },
  // Website enquiry form: submissions per IP per 10 minutes, per email per hour, and the
  // minimum seconds between opening the form and submitting it (bot check)
  enquiry: {
    perIpPer10Min: Number(process.env.ENQUIRY_RATE_LIMIT_PER_10_MIN) || 5,
    perEmailPerHour: Number(process.env.ENQUIRY_EMAIL_LIMIT_PER_HOUR) || 5,
    minFillSeconds: process.env.ENQUIRY_MIN_FILL_SECONDS !== undefined ? Number(process.env.ENQUIRY_MIN_FILL_SECONDS) : 3,
  },
  // Consultation booking (Phase 1B). Odoo Calendar is the source of truth; booking stays off
  // until APPOINTMENT_TYPE_ID names the "PIXOXIQ Consultation" appointment type in Odoo.
  appointment: {
    typeId: Number(process.env.APPOINTMENT_TYPE_ID) || null,
    // Odoo res.users ids: HR manages bookings (the appointment's staff user), CEO is notified
    hrUserId: Number(process.env.APPOINTMENT_HR_USER_ID) || 12,
    ceoUserId: Number(process.env.APPOINTMENT_CEO_USER_ID) || 2,
    // Optional overrides of the notification addresses (otherwise the Odoo users' emails)
    hrEmail: (process.env.APPOINTMENT_HR_EMAIL || '').trim(),
    ceoEmail: (process.env.APPOINTMENT_CEO_EMAIL || '').trim(),
    // What the customer is told; the reserved block is the Odoo appointment type's duration
    meetingMinutes: Math.min(Math.max(Number(process.env.APPOINTMENT_MEETING_MINUTES) || 60, 15), 180),
    // Allowed range for the Odoo type's duration (the internal reserved block), hours
    minBlockHours: 2,
    maxBlockHours: 3,
    timeZone: process.env.APPOINTMENT_TIME_ZONE || 'Asia/Kolkata',
    // How often bookings are refreshed from Odoo (HR changes made directly in Odoo)
    syncSeconds: Math.max(Number(process.env.APPOINTMENT_SYNC_SECONDS) || 120, 15),
    // Admin panel roles that may approve / reject / reschedule / cancel (HR by default)
    managerRoles: (process.env.APPOINTMENT_MANAGER_ROLES || 'hr').split(',').map((r) => r.trim()).filter(Boolean),
    bookingsPerIpPer10Min: Number(process.env.APPOINTMENT_RATE_LIMIT_PER_10_MIN) || 10,
  },
  // Admin panel address used in HR / CEO notification links
  adminUrl: (process.env.ADMIN_PANEL_URL || 'https://pixoxiqinnovation-adminpanel.onrender.com').replace(/\/+$/, ''),
  // Public website URL, used in newsletter verification / unsubscribe links
  siteUrl: (process.env.SITE_URL || 'https://www.pixoxiq.com').replace(/\/+$/, ''),
  // Newsletter email delivery. EMAIL_PROVIDER: "resend" or "brevo" (auto-detected from the key
  // that is set when omitted). Without a provider, subscriptions are confirmed immediately
  // (no verification email) and newsletters cannot be sent.
  email: {
    provider: (process.env.EMAIL_PROVIDER || (process.env.RESEND_API_KEY ? 'resend' : process.env.BREVO_API_KEY ? 'brevo' : '')).toLowerCase(),
    resendApiKey: process.env.RESEND_API_KEY || '',
    brevoApiKey: process.env.BREVO_API_KEY || '',
    fromEmail: process.env.EMAIL_FROM || process.env.BREVO_SENDER_EMAIL || '',
    fromName: process.env.EMAIL_FROM_NAME || process.env.BREVO_SENDER_NAME || 'PIXOXIQ Innovations',
  },
  seedAdmin: {
    name: process.env.SEED_ADMIN_NAME || 'Pixoxiq Admin',
    email: process.env.SEED_ADMIN_EMAIL || 'admin@pixoxiq.com',
    password: process.env.SEED_ADMIN_PASSWORD || 'Admin@12345',
  },
};

export default env;
