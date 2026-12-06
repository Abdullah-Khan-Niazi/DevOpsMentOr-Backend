import { emptyHistogram, histogramBucketIndex } from './latency-histogram';
import { shortHash, sqlFingerprint } from './fingerprint';
import {
  OBS_BUCKET_TTL_SECONDS,
  OBS_SLOW_QUERY_LIST_MAX,
  obsKeys,
} from './observability.constants';
import { execQuietly, type ObsRedis } from './obs-redis';
import { hourId } from './time-buckets';

interface QueryAggregate {
  count: number;
  totalMs: number;
  maxMs: number;
}

interface HourAggregate {
  count: number;
  totalMs: number;
  slow: number;
  histogram: number[];
  queries: Map<string, QueryAggregate>;
}

interface SlowQuery {
  fingerprint: string;
  durationMs: number;
  at: string;
}

interface Fingerprint {
  id: string;
  text: string;
}

const FINGERPRINT_CACHE_MAX = 2_000;
const SLOW_PENDING_MAX = 50;

/**
 * Aggregates DB query timings per SQL fingerprint per UTC hour in memory and
 * flushes them to Redis (hour + day buckets). Slow queries above
 * `slowThresholdMs` are also pushed onto a capped list.
 */
export class DbMetricsRecorder {
  private pending = new Map<string, HourAggregate>();
  private slowPending: SlowQuery[] = [];
  /** raw SQL -> fingerprint; Drizzle emits identical strings so the regex runs once. */
  private fingerprints = new Map<string, Fingerprint>();
  /** fingerprint ids already written to the `obs:db:fp` text map in this process. */
  private writtenFingerprints = new Set<string>();
  private writtenFingerprintsSince = Date.now();
  /** fingerprint id -> text awaiting its first write. */
  private fingerprintTexts = new Map<string, string>();
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly redis: () => ObsRedis,
    readonly slowThresholdMs: number,
  ) {}

  private fingerprintOf(sqlText: string): Fingerprint {
    let fp = this.fingerprints.get(sqlText);
    if (!fp) {
      const text = sqlFingerprint(sqlText);
      fp = { id: shortHash(text), text };
      if (this.fingerprints.size >= FINGERPRINT_CACHE_MAX) {
        this.fingerprints.clear();
      }
      this.fingerprints.set(sqlText, fp);
    }
    return fp;
  }

  record(sqlText: string, durationMs: number, at = Date.now()): void {
    const fp = this.fingerprintOf(sqlText);
    const hour = hourId(at);
    let agg = this.pending.get(hour);
    if (!agg) {
      agg = { count: 0, totalMs: 0, slow: 0, histogram: emptyHistogram(), queries: new Map() };
      this.pending.set(hour, agg);
    }
    const ms = Math.max(0, durationMs);
    agg.count += 1;
    agg.totalMs += ms;
    agg.histogram[histogramBucketIndex(ms)] += 1;
    let q = agg.queries.get(fp.id);
    if (!q) {
      q = { count: 0, totalMs: 0, maxMs: 0 };
      agg.queries.set(fp.id, q);
      if (!this.writtenFingerprints.has(fp.id)) {
        // remember the text for the flush that introduces this id
        this.fingerprintTexts.set(fp.id, fp.text);
      }
    }
    q.count += 1;
    q.totalMs += ms;
    if (ms > q.maxMs) q.maxMs = ms;

    if (ms >= this.slowThresholdMs) {
      agg.slow += 1;
      if (this.slowPending.length < SLOW_PENDING_MAX) {
        this.slowPending.push({
          fingerprint: fp.text,
          durationMs: Math.round(ms * 10) / 10,
          at: new Date(at).toISOString(),
        });
      }
    }
  }

  pendingHours(): number {
    return this.pending.size;
  }

  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.doFlush().finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    if (this.pending.size === 0 && this.slowPending.length === 0) {
      return;
    }
    // Re-send fingerprint texts hourly in case the text map was evicted.
    if (Date.now() - this.writtenFingerprintsSince > 3_600_000) {
      this.writtenFingerprints.clear();
      this.writtenFingerprintsSince = Date.now();
    }
    const batch = this.pending;
    const slow = this.slowPending;
    const texts = this.fingerprintTexts;
    this.pending = new Map();
    this.slowPending = [];
    this.fingerprintTexts = new Map();

    const pipeline = this.redis().pipeline();
    const touched = new Set<string>();
    for (const [hour, agg] of batch) {
      for (const period of [hour, hour.slice(0, 8)]) {
        const totalsKey = obsKeys.dbTotals(period);
        const queriesKey = obsKeys.dbQueries(period);
        const maxKey = obsKeys.dbQueryMax(period);
        touched.add(totalsKey).add(queriesKey).add(maxKey);
        pipeline.hincrby(totalsKey, 'c', agg.count);
        pipeline.hincrbyfloat(totalsKey, 'ms', round1(agg.totalMs));
        if (agg.slow > 0) pipeline.hincrby(totalsKey, 'slow', agg.slow);
        agg.histogram.forEach((n, i) => {
          if (n > 0) pipeline.hincrby(totalsKey, `h${i}`, n);
        });
        for (const [id, q] of agg.queries) {
          pipeline.hincrby(queriesKey, `${id}:c`, q.count);
          pipeline.hincrbyfloat(queriesKey, `${id}:ms`, round1(q.totalMs));
          pipeline.zadd(maxKey, 'GT', round1(q.maxMs), id);
        }
      }
    }
    if (texts.size > 0) {
      pipeline.hset(obsKeys.dbFingerprints(), Object.fromEntries(texts));
    }
    // refresh the text map TTL every flush so live fingerprints never expire
    pipeline.expire(obsKeys.dbFingerprints(), OBS_BUCKET_TTL_SECONDS);
    for (const key of touched) {
      pipeline.expire(key, OBS_BUCKET_TTL_SECONDS);
    }
    if (slow.length > 0) {
      pipeline.lpush(obsKeys.dbSlowList(), ...slow.map((s) => JSON.stringify(s)));
      pipeline.ltrim(obsKeys.dbSlowList(), 0, OBS_SLOW_QUERY_LIST_MAX - 1);
      pipeline.expire(obsKeys.dbSlowList(), OBS_BUCKET_TTL_SECONDS);
    }
    const ok = await execQuietly(pipeline, 'db-metrics');
    if (ok) {
      for (const id of texts.keys()) this.writtenFingerprints.add(id);
    }
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

const INSTRUMENTED = Symbol.for('starDust.obs.instrumented');

type QueryFn = (...args: unknown[]) => unknown;
interface Queryable {
  query: QueryFn;
  execute: QueryFn;
  [INSTRUMENTED]?: boolean;
}
interface PoolLike extends Queryable {
  getConnection: (...args: unknown[]) => Promise<unknown>;
}

function extractSql(arg: unknown): string | null {
  if (typeof arg === 'string') return arg;
  if (arg && typeof arg === 'object' && typeof (arg as { sql?: unknown }).sql === 'string') {
    return (arg as { sql: string }).sql;
  }
  return null;
}

function wrapMethod(target: Queryable, method: 'query' | 'execute', recorder: () => DbMetricsRecorder | null): void {
  const original = target[method];
  if (typeof original !== 'function') return;
  target[method] = function instrumented(this: unknown, ...args: unknown[]): unknown {
    const start = performance.now();
    const result = original.apply(this, args);
    try {
      const rec = recorder();
      const sqlText = rec ? extractSql(args[0]) : null;
      if (rec && sqlText && result && typeof (result as Promise<unknown>).then === 'function') {
        const done = (): void => {
          try {
            rec.record(sqlText, performance.now() - start);
          } catch {
            // never surface metrics failures
          }
        };
        // observe only: the caller still receives (and handles) the original promise
        (result as Promise<unknown>).then(done, done);
      }
    } catch {
      // never surface metrics failures
    }
    return result;
  };
}

function instrumentQueryable(target: Queryable, recorder: () => DbMetricsRecorder | null): void {
  if (!target || target[INSTRUMENTED]) return;
  wrapMethod(target, 'query', recorder);
  wrapMethod(target, 'execute', recorder);
  target[INSTRUMENTED] = true;
}

/**
 * Times every `query`/`execute` issued through a mysql2 promise pool —
 * including connections handed out by `getConnection()`, which Drizzle uses
 * for transactions. Idempotent; the original promise is returned untouched.
 */
export function instrumentMysqlPool(pool: unknown, recorder: () => DbMetricsRecorder | null): void {
  const target = pool as PoolLike;
  if (!target || target[INSTRUMENTED]) return;
  const originalGetConnection = target.getConnection;
  instrumentQueryable(target, recorder);
  if (typeof originalGetConnection === 'function') {
    target.getConnection = function instrumentedGetConnection(this: unknown, ...args: unknown[]) {
      return originalGetConnection.apply(this, args).then((conn) => {
        try {
          instrumentQueryable(conn as Queryable, recorder);
        } catch {
          // never surface metrics failures
        }
        return conn;
      });
    };
  }
}
