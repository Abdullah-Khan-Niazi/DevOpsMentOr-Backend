import {
  OBS_BUCKET_TTL_SECONDS,
  OBS_JOB_ERROR_MAX,
  OBS_JOB_FAILURES_LIST_MAX,
  OBS_JOB_RUNS_LIST_MAX,
  obsKeys,
} from './observability.constants';
import { sqlFingerprint } from './fingerprint';
import { execQuietly, type ObsRedis } from './obs-redis';
import { dayId, hourId } from './time-buckets';

export interface JobRunRecord {
  at: string;
  durationMs: number;
  status: 'succeeded' | 'failed';
  error: string | null;
}

export interface JobFailureRecord {
  name: string;
  at: string;
  durationMs: number;
  error: string;
}

/**
 * PII-safe, single-line job error: Drizzle's `params:` dump is dropped,
 * emails are masked and quoted/numeric literals (e.g. mysql2's
 * `Duplicate entry 'x' for key ...`) become `?`, then truncated to 300 chars.
 */
export function truncateJobError(error: unknown): string {
  const raw =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
  const withoutParams = raw.replace(/\bparams:[\s\S]*$/i, '');
  const masked = withoutParams.replace(/[^\s@'"`]+@[^\s@'"`]+\.[^\s@'"`]+/g, '?');
  const message = sqlFingerprint(masked);
  const singleLine = message.replace(/\s+/g, ' ').trim() || 'Unknown error';
  return singleLine.length > OBS_JOB_ERROR_MAX ? singleLine.slice(0, OBS_JOB_ERROR_MAX) : singleLine;
}

/**
 * Records interval-job runs (Hangfire-style): per-job state hash, a capped
 * recent-runs list, a capped cross-job failures list and hourly/daily
 * success/failure counters. Writes are fire-and-forget: `track` passes the
 * job's result through and rethrows its error unchanged, and never waits on
 * Redis.
 */
export class JobRunRecorder {
  constructor(
    private readonly redis: () => ObsRedis,
    private readonly enabled: () => boolean = () => true,
    private readonly now: () => number = Date.now,
    private readonly instanceId: string = 'local',
  ) {}

  /** Marks the timer start so `nextRunAt` can be derived from the schedule anchor. */
  schedule(name: string, intervalMs: number): void {
    if (!this.enabled()) return;
    const pipeline = this.redis().pipeline();
    pipeline.hset(obsKeys.jobState(name), {
      name,
      intervalMs: String(intervalMs),
      scheduledAt: String(this.now()),
    });
    void execQuietly(pipeline, 'job-schedule');
  }

  async track<T>(name: string, intervalMs: number, fn: () => Promise<T>): Promise<T> {
    if (!this.enabled()) {
      return fn();
    }
    const startedAt = this.now();
    this.writeStart(name, intervalMs, startedAt);
    try {
      const result = await fn();
      this.writeFinish(name, startedAt, null);
      return result;
    } catch (error) {
      this.writeFinish(name, startedAt, error);
      throw error;
    }
  }

  private writeStart(name: string, intervalMs: number, startedAt: number): void {
    try {
      const pipeline = this.redis().pipeline();
      pipeline.hset(obsKeys.jobState(name), {
        name,
        intervalMs: String(intervalMs),
        lastStartedAt: String(startedAt),
        lastStatus: 'running',
        instance: this.instanceId,
      });
      void execQuietly(pipeline, 'job-start');
    } catch {
      // never surface metrics failures
    }
  }

  private writeFinish(name: string, startedAt: number, error: unknown): void {
    try {
      const finishedAt = this.now();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const failed = error !== null;
      const message = failed ? truncateJobError(error) : null;
      const at = new Date(startedAt).toISOString();
      const run: JobRunRecord = {
        at,
        durationMs,
        status: failed ? 'failed' : 'succeeded',
        error: message,
      };

      const pipeline = this.redis().pipeline();
      pipeline.hset(obsKeys.jobState(name), {
        lastFinishedAt: String(finishedAt),
        lastDurationMs: String(durationMs),
        lastStatus: run.status,
        lastError: message ?? '',
      });
      pipeline.lpush(obsKeys.jobRuns(name), JSON.stringify(run));
      pipeline.ltrim(obsKeys.jobRuns(name), 0, OBS_JOB_RUNS_LIST_MAX - 1);
      const field = `${name}:${failed ? 'fail' : 'ok'}`;
      for (const period of [hourId(startedAt), dayId(startedAt)]) {
        pipeline.hincrby(obsKeys.jobCounts(period), field, 1);
        pipeline.expire(obsKeys.jobCounts(period), OBS_BUCKET_TTL_SECONDS);
      }
      if (failed) {
        const failure: JobFailureRecord = { name, at, durationMs, error: message ?? 'Unknown error' };
        pipeline.lpush(obsKeys.jobFailures(), JSON.stringify(failure));
        pipeline.ltrim(obsKeys.jobFailures(), 0, OBS_JOB_FAILURES_LIST_MAX - 1);
      }
      void execQuietly(pipeline, 'job-finish');
    } catch {
      // never surface metrics failures
    }
  }
}
