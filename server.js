import 'dotenv/config'; // tiny; reads PORT from .env locally (hosts set it directly)
import http from 'node:http';

// Start-up order matters on slow hosts: loading the app's modules (mongoose, express, ...) can take
// minutes on a starved container, longer than the host's health check window. So a bare Node HTTP
// server (built in, nothing to load from disk) starts listening first and answers the health check;
// once the Express app is loaded it takes over every request on the same port.
const bootStart = Date.now();
const port = Number(process.env.PORT) || 5000;
let app = null;

const server = http.createServer((req, res) => {
  if (app) return app(req, res);
  const path = (req.url || '/').split('?')[0];
  if (path === '/' || path === '/health' || path === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, status: 'starting' }));
  }
  res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '10' });
  return res.end(JSON.stringify({ success: false, message: 'Server is starting, please try again in a moment' }));
});

server.listen(port, '0.0.0.0', () => console.log(`[boot] node ${process.version}, health check answering on port ${port}`));

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
  process.exit(1);
});

const shutdown = (signal) => {
  console.log(`\n${signal} received, shutting down...`);
  server.close(() => process.exit(0));
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Each module is loaded in turn and timed, so the host log shows where a slow start spends its time
const step = async (name, load) => {
  const t = Date.now();
  const mod = await load();
  console.log(`[boot] loaded ${name} (${Date.now() - t} ms)`);
  return mod;
};

const start = async () => {
  const { default: env } = await step('config', () => import('./src/config/env.js'));
  const { default: connectDB } = await step('database driver', () => import('./src/config/db.js'));
  const { default: expressApp } = await step('app', () => import('./src/app.js'));
  const { startAiBackgroundJobs } = await import('./src/ai/maintenance.js');
  const { startOdooSync } = await import('./src/services/odooSync.js');
  const { startAppointmentSync } = await import('./src/services/appointments.js');
  const { startProductionMonitor } = await import('./src/services/productionMonitor.js');
  const { loadOdooConnection } = await import('./src/services/odoo.js');
  const { startRecruitmentSync } = await import('./src/services/recruitmentSync.js');
  const { emailStatus } = await import('./src/services/emailService.js');
  const { backfillServiceImages } = await import('./src/utils/serviceImages.js');

  // The Express app now answers every request; database queries made before the connection is
  // ready wait for it
  app = expressApp;
  console.log(`🚀 API ready on port ${port} (${env.nodeEnv}) after ${Date.now() - bootStart} ms`);
  const mail = emailStatus();
  console.log(
    mail.configured
      ? `📧 Email: ${mail.provider} from ${mail.fromEmail}`
      : '⚠️  Email NOT configured (set EMAIL_PROVIDER, BREVO_API_KEY, EMAIL_FROM): registration OTPs cannot be sent'
  );

  await connectDB();
  await backfillServiceImages().catch((err) => console.error('[services] image backfill failed:', err.message));
  const { importOriginalTestimonials } = await import('./src/controllers/testimonialController.js');
  await importOriginalTestimonials().catch((err) => console.error('[testimonials] import failed:', err.message));
  startAiBackgroundJobs();
  await loadOdooConnection().catch((err) => console.error('[odoo] could not load settings:', err.message));
  startOdooSync();
  startAppointmentSync();
  startProductionMonitor();
  startRecruitmentSync();
};

start().catch((err) => {
  console.error('Start-up failed:', err);
  process.exit(1);
});
