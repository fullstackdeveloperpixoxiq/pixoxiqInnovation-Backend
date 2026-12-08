// Startup log: each module is loaded in turn and timed, so a host log shows where a start stops
// (static imports would load everything before the first line could print).
const bootStart = Date.now();
console.log(`[boot] node ${process.version}, starting`);
const step = async (name, load) => {
  const t = Date.now();
  const mod = await load();
  console.log(`[boot] loaded ${name} (${Date.now() - t} ms)`);
  return mod;
};

const { default: env } = await step('./src/config/env.js', () => import('./src/config/env.js'));
const { default: connectDB } = await step('./src/config/db.js', () => import('./src/config/db.js'));
const { default: app } = await step('./src/app.js', () => import('./src/app.js'));
const { startAiBackgroundJobs } = await step('./src/ai/maintenance.js', () => import('./src/ai/maintenance.js'));
const { startOdooSync } = await step('./src/services/odooSync.js', () => import('./src/services/odooSync.js'));
const { startAppointmentSync } = await step('./src/services/appointments.js', () => import('./src/services/appointments.js'));
const { loadOdooConnection } = await step('./src/services/odoo.js', () => import('./src/services/odoo.js'));
const { startRecruitmentSync } = await step('./src/services/recruitmentSync.js', () => import('./src/services/recruitmentSync.js'));
const { emailStatus } = await step('./src/services/emailService.js', () => import('./src/services/emailService.js'));
const { backfillServiceImages } = await step('./src/utils/serviceImages.js', () => import('./src/utils/serviceImages.js'));
console.log(`[boot] all modules loaded in ${Date.now() - bootStart} ms`);

const start = async () => {
  // Listen first so the host's health check (/ or /health, no database needed) passes
  // right away; database queries made before the connection is ready wait for it.
  const server = app.listen(env.port, '0.0.0.0', () => {
    console.log(`🚀 API listening on port ${env.port} (${env.nodeEnv})`);
    const mail = emailStatus();
    console.log(
      mail.configured
        ? `📧 Email: ${mail.provider} from ${mail.fromEmail}`
        : '⚠️  Email NOT configured (set EMAIL_PROVIDER, BREVO_API_KEY, EMAIL_FROM): registration OTPs cannot be sent'
    );
  });

  await connectDB();
  await backfillServiceImages().catch((err) => console.error('[services] image backfill failed:', err.message));
  startAiBackgroundJobs();
  await loadOdooConnection().catch((err) => console.error('[odoo] could not load settings:', err.message));
  startOdooSync();
  startAppointmentSync();
  startRecruitmentSync();

  const shutdown = (signal) => {
    console.log(`\n${signal} received, shutting down...`);
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
};

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
  process.exit(1);
});

start();
