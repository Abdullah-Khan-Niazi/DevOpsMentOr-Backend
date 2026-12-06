import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/app/cache/redis', () => ({
  redisClient: { pipeline: vi.fn(), get: vi.fn(), set: vi.fn() },
  cacheKeys: {},
}));

import { RequestMetricsRecorder } from '../../../src/shared/observability/request-metrics.recorder';
import {
  DbMetricsRecorder,
  instrumentMysqlPool,
} from '../../../src/shared/observability/db-metrics.recorder';
import { JobRunRecorder, truncateJobError } from '../../../src/shared/observability/job-run.recorder';
import type { ObsRedis } from '../../../src/shared/observability/obs-redis';
import { PageViewService, resolveViewTime } from '../../../src/features/analytics/services/page-view.service';
import { shouldSkipRequestMetrics } from '../../../src/shared/observability/request-metrics.middleware';

type Call = [string, ...unknown[]];

/** Pipeline double that records every command and resolves exec() with OK results. */
function fakeRedis(execResult: () => Promise<unknown> = async () => []) {
  const pipelines: Call[][] = [];
  const redis = {
    pipeline: () => {
      const calls: Call[] = [];
      pipelines.push(calls);
      const proxy: Record<string, unknown> = new Proxy(
        {},
        {
          get: (_t, prop: string) => {
            if (prop === 'exec') {
              return async () => {
                const r = await execResult();
                return Array.isArray(r) && r.length === 0 ? calls.map(() => [null, 'OK']) : r;
              };
            }
            return (...args: unknown[]) => {
              calls.push([prop, ...args]);
              return proxy;
            };
          },
        },
      );
      return proxy;
    },
  };
  return { redis: redis as unknown as ObsRedis, pipelines };
}

const AT = Date.UTC(2026, 11, 6, 12, 15);

describe('RequestMetricsRecorder', () => {
  it('aggregates in memory and flushes HINCRBY deltas to hour and day buckets', async () => {
    const { redis, pipelines } = fakeRedis();
    const rec = new RequestMetricsRecorder(() => redis);
    rec.record('get', '/api/v1/x', 200, 12, AT);
    rec.record('GET', '/api/v1/x', 503, 40, AT);
    rec.record('POST', '/api/v1/y', 404, 3, AT);
    expect(pipelines).toHaveLength(0); // nothing touches Redis until flush
    await rec.flush();

    const calls = pipelines[0];
    expect(calls).toContainEqual(['hincrby', 'obs:req:2026120612:t', 'c', 3]);
    expect(calls).toContainEqual(['hincrby', 'obs:req:20261206:t', 'c', 3]);
    expect(calls).toContainEqual(['hincrby', 'obs:req:2026120612:t', 's5', 1]);
    expect(calls).toContainEqual(['hincrby', 'obs:req:2026120612:r', 'GET /api/v1/x|c', 2]);
    expect(calls).toContainEqual(['hincrby', 'obs:req:2026120612:r', 'GET /api/v1/x|e5', 1]);
    expect(calls).toContainEqual(['hincrby', 'obs:req:2026120612:r', 'POST /api/v1/y|e4', 1]);
    expect(calls).toContainEqual(['hincrby', 'obs:req:2026120612:r', 'GET /api/v1/x|h2', 1]); // 12ms -> (10,25]
    expect(calls.filter((c) => c[0] === 'expire')).toHaveLength(4);
    expect(rec.pendingHours()).toBe(0);

    await rec.flush();
    expect(pipelines).toHaveLength(1); // empty flush is a no-op
  });

  it('never throws when Redis fails', async () => {
    const { redis } = fakeRedis(async () => {
      throw new Error('ECONNREFUSED');
    });
    const rec = new RequestMetricsRecorder(() => redis);
    rec.record('GET', '/a', 200, 1, AT);
    await expect(rec.flush()).resolves.toBeUndefined();
  });

  it('skips probes, preflights, uploads and the beacon itself', () => {
    expect(shouldSkipRequestMetrics('GET', '/health')).toBe(true);
    expect(shouldSkipRequestMetrics('GET', '/api/v1/ping')).toBe(true);
    expect(shouldSkipRequestMetrics('POST', '/api/v1/telemetry/pageviews')).toBe(true);
    expect(shouldSkipRequestMetrics('OPTIONS', '/api/v1/users')).toBe(true);
    expect(shouldSkipRequestMetrics('GET', '/uploads/a.png')).toBe(true);
    expect(shouldSkipRequestMetrics('GET', '/api/v1/users')).toBe(false);
  });
});

describe('DbMetricsRecorder + instrumentMysqlPool', () => {
  it('times pool and transaction-connection queries without altering results', async () => {
    const { redis, pipelines } = fakeRedis();
    const rec = new DbMetricsRecorder(() => redis, 200);
    const conn = { query: vi.fn(async () => [['row']]), execute: vi.fn(async () => [[]]) };
    const pool = {
      query: vi.fn(async () => [['pool-row']]),
      execute: vi.fn(async () => {
        throw new Error('ER_DUP_ENTRY');
      }),
      getConnection: vi.fn(async () => conn),
    };
    instrumentMysqlPool(pool, () => rec);
    instrumentMysqlPool(pool, () => rec); // idempotent

    await expect(pool.query({ sql: 'select * from `t` where id in (?, ?)' }, [1, 2])).resolves.toEqual([['pool-row']]);
    await expect(pool.execute('insert into `t` values (?)', [1])).rejects.toThrow('ER_DUP_ENTRY');
    const c = (await pool.getConnection()) as typeof conn;
    await c.query('begin');
    await new Promise((r) => setImmediate(r));

    await rec.flush();
    const calls = pipelines[0];
    // bucket keys depend on the wall clock here, so match any totals key
    const totals = calls.filter((call) => call[0] === 'hincrby' && String(call[1]).endsWith(':t') && call[2] === 'c');
    expect(totals[0][3]).toBe(3); // pool query + failed execute + transaction query
    const fpWrite = calls.find((call) => call[0] === 'hset' && call[1] === 'obs:db:fp');
    expect(Object.values(fpWrite?.[2] as Record<string, string>)).toContain('select * from `t` where id in (?)');
  });

  it('records slow queries in a capped list', async () => {
    const { redis, pipelines } = fakeRedis();
    const rec = new DbMetricsRecorder(() => redis, 200);
    rec.record('select sleep(?)', 350, AT);
    rec.record('select ?', 2, AT);
    await rec.flush();
    const calls = pipelines[0];
    const push = calls.find((c) => c[0] === 'lpush');
    expect(push?.[1]).toBe('obs:db:slow');
    expect(JSON.parse(String(push?.[2]))).toEqual({ fingerprint: 'select sleep(?)', durationMs: 350, at: '2026-12-06T12:15:00.000Z' });
    expect(calls).toContainEqual(['ltrim', 'obs:db:slow', 0, 199]);
    expect(calls).toContainEqual(['hincrby', 'obs:db:2026120612:t', 'slow', 1]);
    expect(calls.some((c) => c[0] === 'zadd' && c[2] === 'GT' && c[3] === 350)).toBe(true);
  });

  it('never throws into the query path when recording fails', async () => {
    const pool = { query: vi.fn(async () => 'ok'), execute: vi.fn(), getConnection: vi.fn() };
    const broken = {
      record: () => {
        throw new Error('boom');
      },
    } as unknown as DbMetricsRecorder;
    instrumentMysqlPool(pool, () => broken);
    await expect(pool.query('select 1')).resolves.toBe('ok');
  });
});

describe('JobRunRecorder', () => {
  it('passes results through and records success state, run list and counters', async () => {
    const { redis, pipelines } = fakeRedis();
    let t = AT;
    const rec = new JobRunRecorder(() => redis, () => true, () => t, 'inst1');
    const result = await rec.track('job-x', 60_000, async () => {
      t += 25;
      return 7;
    });
    expect(result).toBe(7);
    const start = pipelines[0];
    expect(start[0]).toEqual(['hset', 'obs:job:job-x', expect.objectContaining({ lastStatus: 'running', instance: 'inst1' })]);
    const finish = pipelines[1];
    expect(finish).toContainEqual(['hset', 'obs:job:job-x', expect.objectContaining({ lastStatus: 'succeeded', lastDurationMs: '25' })]);
    expect(finish).toContainEqual(['hincrby', 'obs:job:2026120612:n', 'job-x:ok', 1]);
    expect(finish).toContainEqual(['hincrby', 'obs:job:20261206:n', 'job-x:ok', 1]);
    expect(finish.some((c) => c[0] === 'lpush' && c[1] === 'obs:job:failures')).toBe(false);
  });

  it('rethrows job errors and records a truncated failure', async () => {
    const { redis, pipelines } = fakeRedis();
    const rec = new JobRunRecorder(() => redis, () => true, () => AT);
    const err = new Error(`db exploded ${'x'.repeat(500)}`);
    await expect(rec.track('job-y', 1000, async () => Promise.reject(err))).rejects.toBe(err);
    const finish = pipelines[1];
    const failure = finish.find((c) => c[0] === 'lpush' && c[1] === 'obs:job:failures');
    const parsed = JSON.parse(String(failure?.[2]));
    expect(parsed.name).toBe('job-y');
    expect(parsed.error.length).toBe(300);
    expect(finish).toContainEqual(['hincrby', 'obs:job:2026120612:n', 'job-y:fail', 1]);
  });

  it('is a transparent pass-through when disabled', async () => {
    const { redis, pipelines } = fakeRedis();
    const rec = new JobRunRecorder(() => redis, () => false);
    await expect(rec.track('j', 1, async () => 'v')).resolves.toBe('v');
    expect(pipelines).toHaveLength(0);
  });

  it('scrubs SQL params and literal values from error messages', () => {
    const drizzle = truncateJobError(
      new Error('Failed query: insert into `leaderboard_history` (`user_id`, `points`) values (?, ?)\nparams: 17,420'),
    );
    expect(drizzle).toBe('Failed query: insert into `leaderboard_history` (`user_id`, `points`) values (?, ?)');
    const dup = truncateJobError(new Error("Duplicate entry 'jane@x.com' for key 'users_email_key'"));
    expect(dup).not.toContain('jane');
    expect(truncateJobError(new Error('user jane.doe@example.org failed after 42 tries'))).toBe(
      'user ? failed after ? tries',
    );
  });

  it('truncates non-Error values safely', () => {
    expect(truncateJobError('a\n  b')).toBe('a b');
    expect(truncateJobError(undefined)).toBe('Unknown error');
  });
});

describe('PageViewService', () => {
  it('normalizes paths, aggregates per hour+day and keeps visitors only for HLL', async () => {
    const repo = {
      admitPaths: vi.fn(async (entries: unknown[]) => entries.map(() => true)),
      writePageViews: vi.fn(async () => undefined),
    };
    const service = new PageViewService({ repo, now: () => AT });
    const result = await service.ingest(
      {
        sid: 'sess1',
        views: [
          { path: '/courses/42?x=1' },
          { path: '/courses/43' },
          { path: '/users/a@b.co', at: new Date(AT - 3 * 3_600_000).toISOString() },
        ],
      },
      null,
    );
    expect(result).toEqual({ accepted: 3 });
    const writes = repo.writePageViews.mock.calls[0][0] as Array<{ period: string; path: string; views: number; visitors: string[] }>;
    expect(writes).toContainEqual(expect.objectContaining({ period: '2026120612', path: '/courses/:id', views: 2, visitors: ['s:sess1'] }));
    expect(writes).toContainEqual(expect.objectContaining({ period: '20261206', path: '/courses/:id', views: 2 }));
    expect(writes).toContainEqual(expect.objectContaining({ period: '2026120609', path: '/users/:id', views: 1 }));
    expect(JSON.stringify(writes)).not.toContain('a@b.co');
  });

  it('prefers the user id over sid and folds unadmitted paths into (other)', async () => {
    const repo = {
      admitPaths: vi.fn(async (entries: unknown[]) => entries.map(() => false)),
      writePageViews: vi.fn(async () => undefined),
    };
    const service = new PageViewService({ repo, now: () => AT });
    await service.ingest({ sid: 's', views: [{ path: '/a' }, { path: '/b' }] }, '17');
    const writes = repo.writePageViews.mock.calls[0][0] as Array<{ path: string; views: number; visitors: string[] }>;
    expect(writes).toHaveLength(2); // hour + day
    expect(writes.every((w) => w.path === '(other)' && w.views === 2 && w.visitors[0] === 'u:17')).toBe(true);
  });

  it('clamps client timestamps to the last 24h', () => {
    expect(resolveViewTime(undefined, AT)).toBe(AT);
    expect(resolveViewTime(new Date(AT - 2 * 86_400_000).toISOString(), AT)).toBe(AT);
    expect(resolveViewTime(new Date(AT + 3 * 60_000).toISOString(), AT)).toBe(AT);
    expect(resolveViewTime(new Date(AT - 60_000).toISOString(), AT)).toBe(AT - 60_000);
  });
});
