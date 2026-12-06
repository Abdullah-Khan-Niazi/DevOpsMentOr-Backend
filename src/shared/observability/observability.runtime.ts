import { randomUUID } from 'node:crypto';
import { env } from '../../app/config';
import { redisClient } from '../../app/cache/redis';
import { DbMetricsRecorder } from './db-metrics.recorder';
import { JobRunRecorder } from './job-run.recorder';
import { OBS_FLUSH_INTERVAL_MS, OBS_INSTANCE_TTL_SECONDS, obsKeys } from './observability.constants';
import { RequestMetricsRecorder } from './request-metrics.recorder';

/**
 * Process-wide observability recorders. Recording only happens while the
 * flusher is running (started by `startServer`), so unit tests and one-off
 * scripts that import the DB pool never accumulate metrics or touch Redis.
 */
let flushTimer: NodeJS.Timeout | null = null;

/** Identifies this process so a job left `running` by a dead process can be detected. */
export const OBS_INSTANCE_ID = randomUUID().replace(/-/g, '').slice(0, 12);

export const requestMetrics = new RequestMetricsRecorder(() => redisClient);
export const dbMetrics = new DbMetricsRecorder(() => redisClient, env.OBSERVABILITY_SLOW_QUERY_MS);
export const jobRunRecorder = new JobRunRecorder(
  () => redisClient,
  () => flushTimer !== null,
  Date.now,
  OBS_INSTANCE_ID,
);

function heartbeat(): void {
  redisClient
    .set(obsKeys.instanceAlive(OBS_INSTANCE_ID), '1', 'EX', OBS_INSTANCE_TTL_SECONDS)
    .catch(() => undefined);
}

export function isObservabilityActive(): boolean {
  return flushTimer !== null;
}

export function startObservability(): void {
  if (flushTimer) return;
  heartbeat();
  flushTimer = setInterval(() => {
    heartbeat();
    void requestMetrics.flush();
    void dbMetrics.flush();
  }, OBS_FLUSH_INTERVAL_MS);
  flushTimer.unref();
}

/** Stops the flusher and writes whatever is still pending. */
export async function stopObservability(): Promise<void> {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  await Promise.all([requestMetrics.flush(), dbMetrics.flush()]);
}

