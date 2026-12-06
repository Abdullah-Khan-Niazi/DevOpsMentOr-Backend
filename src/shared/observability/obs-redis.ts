import type Redis from 'ioredis';
import { logger } from '../logger';

/** The slice of the Redis client the recorders write through (mockable in tests). */
export type ObsRedis = Pick<Redis, 'pipeline'>;

/** Pipeline returned by `ObsRedis.pipeline()`. */
export type ObsPipeline = ReturnType<ObsRedis['pipeline']>;

let lastWarnAt = 0;

/**
 * Executes a pipeline without ever throwing: observability writes are
 * best-effort and must not surface in request, query or job paths. Failures
 * are logged at most once a minute.
 */
export async function execQuietly(pipeline: ObsPipeline, scope: string): Promise<boolean> {
  try {
    const results = await pipeline.exec();
    const failed = results?.find(([err]) => err);
    if (failed) {
      throw failed[0];
    }
    return true;
  } catch (err) {
    const now = Date.now();
    if (now - lastWarnAt > 60_000) {
      lastWarnAt = now;
      logger.warn({ err, scope }, 'Observability metrics write failed; dropping batch');
    }
    return false;
  }
}
