import { createApp } from './app';
import { env } from './config';
import { logger } from '../shared/logger';
import { connectDatabase, disconnectDatabase } from './database';
import { connectRedis, disconnectRedis } from './cache/redis';
import { labTtlMonitorJob } from '../features/labs';
import { leaderboardComputationJob } from '../features/gamification';
import { planService, subscriptionExpiryJob } from '../features/billing';
import { emailAdapter } from '../features/notifications';
import { startObservability, stopObservability } from '../shared/observability';
import { describeAuthDeployment } from './config/auth-deployment';

export async function startServer(): Promise<void> {
  await connectDatabase();
  await connectRedis();
  // Pricing, entitlements and seat limits read the plan catalog synchronously: load it before accepting requests.
  await planService.start();
  // Every platform email is a database template: make sure the built-in catalog exists.
  const mail = await emailAdapter.syncDefaults();
  if (mail.inserted || mail.upgraded) {
    logger.info(mail, 'Email template catalog synchronised');
  }

  for (const finding of describeAuthDeployment(env)) {
    logger[finding.level]({ check: finding.check }, finding.message);
  }

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info(`Server listening on port ${env.PORT} [${env.NODE_ENV}]`);
    logger.info(`API base path: ${env.API_PREFIX}`);
    logger.info(`Swagger docs: http://localhost:${env.PORT}/api-docs`);
  });

  startObservability();
  labTtlMonitorJob.start();
  leaderboardComputationJob.start();
  subscriptionExpiryJob.start();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`${signal} received. Shutting down gracefully...`);
    labTtlMonitorJob.stop();
    leaderboardComputationJob.stop();
    subscriptionExpiryJob.stop();
    planService.stop();
    server.close(() => {
      void (async () => {
        await stopObservability().catch(() => undefined);
        await disconnectRedis();
        await disconnectDatabase();
        process.exit(0);
      })();
    });
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}
