/**
 * In-house observability (request / DB / job / page-view metrics).
 *
 * Every metric is an aggregate stored in Redis under the `obs:` namespace in
 * UTC hourly AND daily buckets (hour ids `YYYYMMDDHH`, day ids `YYYYMMDD`).
 * Hour buckets serve the 24h view, day buckets the 7d/30d views, so a 30-day
 * read touches ~30 keys instead of 720. No PII is ever written: routes are
 * templates, SQL is a literal-free fingerprint, page paths are normalized,
 * and visitor ids only ever enter HyperLogLog sketches.
 */

/** Upper bounds (ms) of the fixed latency histogram; the last bucket is +inf. */
export const LATENCY_BUCKETS_MS: readonly number[] = Object.freeze([
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, Number.POSITIVE_INFINITY,
]);

/** Bucket TTL: long enough for the 30d view plus a safety margin. */
export const OBS_BUCKET_TTL_SECONDS = 35 * 24 * 60 * 60;

/** In-memory aggregates are flushed to Redis on this cadence. */
export const OBS_FLUSH_INTERVAL_MS = 5_000;

/** Liveness key TTL of a running process (refreshed every flush). */
export const OBS_INSTANCE_TTL_SECONDS = 30;

/** Capped list lengths. */
export const OBS_SLOW_QUERY_LIST_MAX = 200;
export const OBS_JOB_RUNS_LIST_MAX = 50;
export const OBS_JOB_FAILURES_LIST_MAX = 100;

/** Truncation limits. */
export const OBS_SQL_FINGERPRINT_MAX = 400;
export const OBS_JOB_ERROR_MAX = 300;
export const OBS_PAGE_PATH_MAX = 200;

/** Distinct page paths accepted per bucket; overflow is counted as `(other)`. */
export const OBS_MAX_PATHS_PER_BUCKET = 2_000;
export const OBS_OTHER_PATH = '(other)';

/** Route label for requests that matched no Express route. */
export const OBS_UNMATCHED_ROUTE = '(unmatched)';

export type ObsPeriod = string;

/**
 * Redis key builders. `period` is an hour id (`YYYYMMDDHH`) or a day id
 * (`YYYYMMDD`); readers compute the exact key list from the bucket range,
 * never KEYS/SCAN.
 */
export const obsKeys = {
  /** Hash: `c`, `ms`, `s2`..`s5`, `h0`..`h10` (global request totals). */
  requestTotals: (period: ObsPeriod): string => `obs:req:${period}:t`,
  /** Hash: `{METHOD route}|c|e5|e4|ms|h{i}` per route template. */
  requestRoutes: (period: ObsPeriod): string => `obs:req:${period}:r`,
  /** Hash: `c`, `ms`, `slow`, `h0`..`h10` (global DB totals). */
  dbTotals: (period: ObsPeriod): string => `obs:db:${period}:t`,
  /** Hash: `{fpId}:c`, `{fpId}:ms` per SQL fingerprint. */
  dbQueries: (period: ObsPeriod): string => `obs:db:${period}:q`,
  /** Sorted set: member fpId, score = max duration (ZADD GT). */
  dbQueryMax: (period: ObsPeriod): string => `obs:db:${period}:max`,
  /** Hash: fpId -> fingerprint text (written once per fingerprint, TTL refreshed). */
  dbFingerprints: (): string => 'obs:db:fp',
  /** List (capped): JSON `{ fingerprint, durationMs, at }`, newest first. */
  dbSlowList: (): string => 'obs:db:slow',
  /** Hash: per-job state. */
  jobState: (name: string): string => `obs:job:${name}`,
  /** List (capped): JSON run records for one job, newest first. */
  jobRuns: (name: string): string => `obs:job:${name}:runs`,
  /** List (capped): JSON failure records across all jobs, newest first. */
  jobFailures: (): string => 'obs:job:failures',
  /** Hash: `{name}:ok`, `{name}:fail` run counters. */
  jobCounts: (period: ObsPeriod): string => `obs:job:${period}:n`,
  /** String counter: page views in the bucket. */
  pageViewTotal: (period: ObsPeriod): string => `obs:pv:${period}:n`,
  /** Hash: normalized path -> views. */
  pageViewPaths: (period: ObsPeriod): string => `obs:pv:${period}:p`,
  /** HyperLogLog: visitors in the bucket. */
  pageViewVisitors: (period: ObsPeriod): string => `obs:pv:${period}:uv`,
  /** HyperLogLog: visitors of one path (pathId = short hash) in the bucket. */
  pageViewPathVisitors: (period: ObsPeriod, pathId: string): string =>
    `obs:pv:${period}:uv:${pathId}`,
  /** String with short TTL, refreshed by a live process's flusher. */
  instanceAlive: (instanceId: string): string => `obs:instance:${instanceId}`,
  /** JSON revenue summary cache (60s). */
  revenueCache: (range: string): string => `obs:revenue:${range}`,
} as const;

/** Stable ids of the recorded interval jobs (used as Redis key parts). */
export const OBS_JOB_NAMES = {
  LAB_TTL_MONITOR: 'lab-ttl-monitor',
  LEADERBOARD_COMPUTATION: 'leaderboard-computation',
  SUBSCRIPTION_EXPIRY: 'subscription-expiry',
} as const;
