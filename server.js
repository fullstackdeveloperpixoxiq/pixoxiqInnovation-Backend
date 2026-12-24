import env from './src/config/env.js';
import connectDB from './src/config/db.js';
import app from './src/app.js';
import { startAiBackgroundJobs } from './src/ai/maintenance.js';
import { startOdooSync } from './src/services/odooSync.js';
import { startAppointmentSync } from './src/services/appointments.js';
import { startProductionMonitor } from './src/services/productionMonitor.js';
import { loadOdooConnection } from './src/services/odoo.js';
import { startRecruitmentSync } from './src/services/recruitmentSync.js';
import { emailStatus } from './src/services/emailService.js';
import { backfillServiceImages } from './src/utils/serviceImages.js';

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
  startProductionMonitor();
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
