import { loadConfig } from './config.ts';
import { logger } from './logger.ts';
import { RecoveryJournal } from './journal.ts';
import { SettingsStore } from './settings-store.ts';
import { DatabasePool } from './db.ts';
import { JobManager } from './jobs.ts';
import { BaileysClient } from './baileys-client.ts';
import { createHttpServer } from './server.ts';
import { replayPendingJournal } from './forwarder.ts';
import type { GatewayMetrics } from './types.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  logger.setLevel(config.LOG_LEVEL);

  const settingsStore = new SettingsStore(config.JOURNAL_DIR, config);

  logger.info('Starting CB WhatsApp Gateway...', {
    port: config.PORT,
    provider: config.PROVIDER_MODE,
    sessionId: config.SESSION_ID,
    n8nReplyWebhook: config.N8N_REPLY_WEBHOOK_URL,
  });

  const journal = new RecoveryJournal(config.JOURNAL_DIR);
  const metrics: GatewayMetrics = {
    inboundReceived: 0,
    inboundForwarded: 0,
    inboundFailedJournaled: 0,
    inboundDroppedGroup: 0,
    inboundDroppedOutgoing: 0,
    inboundDroppedNonText: 0,
    outboundSent: 0,
    outboundFailed: 0,
  };

  const client = new BaileysClient(config, journal, metrics);
  const db = new DatabasePool(config);
  const jobManager = new JobManager();
  const server = createHttpServer(config, client, journal, metrics, settingsStore, db, jobManager);

  server.listen(config.PORT, config.HOST, () => {
    const displayHost = config.HOST === '0.0.0.0' ? '127.0.0.1' : config.HOST;
    logger.info(`CB WhatsApp Gateway listening on http://${config.HOST}:${config.PORT}`);
    if (config.PROVIDER_MODE === 'baileys') {
      logger.info(`Open http://${displayHost}:${config.PORT}/gateway in your browser to scan the WhatsApp QR code.`);
    }
  });

  if (config.PROVIDER_MODE === 'baileys') {
    await client.start();
  }

  const replayTimer = setInterval(() => {
    if (journal.getPendingCount() > 0 || journal.getPendingStatusCount() > 0) {
      replayPendingJournal(config, journal).catch(err =>
        logger.error('Journal replay error', { error: String(err) })
      );
    }
  }, 30000);

  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}. Shutting down gracefully...`);
    clearInterval(replayTimer);
    server.close(() => {
      logger.info('HTTP server closed.');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(err => {
  logger.error('Fatal startup error in CB WhatsApp Gateway', {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
