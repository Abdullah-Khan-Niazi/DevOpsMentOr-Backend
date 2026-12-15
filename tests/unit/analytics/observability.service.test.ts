import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadSeededPlans } from '../../helpers/plan-catalog';

beforeAll(loadSeededPlans);

vi.mock('../../../src/app/cache/redis', () => ({
  redisClient: { pipeline: vi.fn(), get: vi.fn(), set: vi.fn() },
  cacheKeys: {},
}));

import {
  computeNextRunAt,
  mergeQueryBuckets,
  mergeRouteHashes,
  slowestRoutes,
  toRouteStats,
  topRoutesByCount,
  zeroFill,
} from '../../../src/features/analytics/services/observability.aggregation';
import {
  ObservabilityService,
  monthlyValue,
  type ObservabilityServiceDeps,
} from '../../../src/features/analytics/services/observability.service';
import { buildBuckets } from '../../../src/shared/observability/time-buckets';

const NOW = Date.UTC(2026, 11, 6, 12, 30);

describe('observability aggregation helpers', () => {
  it('zero-fills a series for every bucket', () => {
    const buckets = buildBuckets('hour', 3, NOW);
    const values = new Map([[buckets[1].id, 7]]);
    expect(zeroFill(buckets, values, (b, v) => ({ bucket: b.iso, n: v ?? 0 }))).toEqual([
      { bucket: '2026-12-06T10:00:00.000Z', n: 0 },
      { bucket: '2026-12-06T11:00:00.000Z', n: 7 },
      { bucket: '2026-12-06T12:00:00.000Z', n: 0 },
    ]);
  });

  it('merges route hashes across buckets and ranks them', () => {
    const merged = mergeRouteHashes([
      { 'GET /api/v1/a|c': '10', 'GET /api/v1/a|ms': '100', 'GET /api/v1/a|h1': '10' },
      { 'GET /api/v1/a|c': '5', 'GET /api/v1/a|ms': '50', 'GET /api/v1/a|h1': '5', 'GET /api/v1/a|e5': '2' },
      { 'POST /api/v1/b|c': '4', 'POST /api/v1/b|ms': '4000', 'POST /api/v1/b|h7': '4' },
      { 'GET /api/v1/c|c': '6', 'GET /api/v1/c|ms': '1200', 'GET /api/v1/c|h5': '6' },
    ]);
    const stats = toRouteStats(merged);
    const a = stats.find((s) => s.route === '/api/v1/a');
    expect(a).toEqual({ method: 'GET', route: '/api/v1/a', count: 15, errors: 2, avgMs: 10, p95Ms: 9.8 });
    expect(topRoutesByCount(stats).map((s) => s.route)).toEqual(['/api/v1/a', '/api/v1/c', '/api/v1/b']);
    // b has only 4 requests: excluded from slowest (min 5)
    expect(slowestRoutes(stats).map((s) => s.route)).toEqual(['/api/v1/c', '/api/v1/a']);
  });

  it('merges query counters and keeps the max of per-bucket maxima', () => {
    const merged = mergeQueryBuckets(
      [{ 'abc:c': '2', 'abc:ms': '30' }, { 'abc:c': '1', 'abc:ms': '15' }],
      [{ abc: 20 }, { abc: 15 }],
    );
    expect(merged.get('abc')).toEqual({ count: 3, totalMs: 45, maxMs: 20 });
  });

  it('computes the next run from the schedule anchor', () => {
    const anchor = NOW - 150_000;
    expect(computeNextRunAt(60_000, NOW, anchor, null)).toBe(anchor + 180_000);
    expect(computeNextRunAt(60_000, NOW, null, NOW - 10_000)).toBe(NOW + 50_000);
    expect(computeNextRunAt(60_000, NOW, null, null)).toBeNull();
  });

  it('derives MRR from paid amount and inferred cycle', () => {
    const day = 86_400;
    expect(monthlyValue({ planType: 'premium', startSec: 0, endSec: 30 * day, lastPaidAmount: 15 })).toBe(15);
    expect(monthlyValue({ planType: 'premium', startSec: 0, endSec: 365 * day, lastPaidAmount: 120 })).toBe(10);
    // no paid order: catalog price (premium monthly 19)
    expect(monthlyValue({ planType: 'premium', startSec: 0, endSec: 30 * day, lastPaidAmount: null })).toBe(19);
  });
});

function makeDeps(overrides: Partial<ObservabilityServiceDeps['metrics']> = {}): ObservabilityServiceDeps {
  const metrics: ObservabilityServiceDeps['metrics'] = {
    readRequestBuckets: vi.fn(async (periods: string[]) => ({
      totals: periods.map((p) =>
        p === '2026120612' ? { c: '10', ms: '200', s2: '7', s4: '2', s5: '1', h2: '10' } : {},
      ),
      routes: periods.map((p) =>
        p === '2026120612' ? { 'GET /api/v1/x|c': '10', 'GET /api/v1/x|ms': '200', 'GET /api/v1/x|h2': '10', 'GET /api/v1/x|e5': '1' } : {},
      ),
    })),
    readDbBuckets: vi.fn(async (periods: string[]) => ({
      totals: periods.map((p) => (p === '2026120611' ? { c: '4', ms: '40', slow: '1', h1: '4' } : {})),
      queries: periods.map((p) => (p === '2026120611' ? { 'fp1:c': '4', 'fp1:ms': '40' } : {})),
      maxes: periods.map((p) => (p === '2026120611' ? { fp1: 25 } : {})),
      fingerprintTexts: { fp1: 'select ? from `t`' },
      slowList: [
        JSON.stringify({ fingerprint: 'select ? from `t`', durationMs: 250, at: '2026-12-06T11:10:00.000Z' }),
        JSON.stringify({ fingerprint: 'old', durationMs: 900, at: '2026-11-01T00:00:00.000Z' }),
      ],
    })),
    readJobs: vi.fn(async (names: string[]) => ({
      states: names.map((n) =>
        n === 'job-a'
          ? { lastStartedAt: String(NOW - 5_000), lastStatus: 'failed', lastDurationMs: '12', lastError: 'boom', intervalMs: '60000', scheduledAt: String(NOW - 90_000) }
          : n === 'job-b'
            ? { lastStartedAt: String(NOW - 1_000), lastStatus: 'running', instance: 'dead1' }
            : {},
      ),
      counts: [{ 'job-a:ok': '3', 'job-a:fail': '1' }],
      failures: [JSON.stringify({ name: 'job-a', at: new Date(NOW - 5_000).toISOString(), durationMs: 12, error: 'boom' })],
    })),
    instancesAlive: vi.fn(async (ids: string[]) => ids.map(() => false)),
    readPageViewBuckets: vi.fn(async (periods: string[]) => ({
      totals: periods.map((p) => (p === '2026120612' ? 5 : 0)),
      paths: periods.map((p) => (p === '2026120612' ? { '/dashboard': '3', '/courses/:id': '2' } : {})),
      visitors: periods.map((p) => (p === '2026120612' ? 2 : 0)),
      uniqueVisitors: 2,
    })),
    countPathVisitors: vi.fn(async (_periods: string[], ids: string[]) => ids.map(() => 1)),
    getCachedJson: vi.fn(async () => null),
    setCachedJson: vi.fn(async () => undefined),
    ...overrides,
  };
  return {
    metrics,
    revenue: {
      hasAnyBillingData: vi.fn(async () => true),
      mostCommonCurrency: vi.fn(async () => 'USD'),
      paidByHour: vi.fn(async () => [
        { hour: Math.floor(Date.UTC(2026, 11, 6, 9) / 3_600_000), currency: 'USD', amount: 19 },
        { hour: Math.floor(Date.UTC(2026, 11, 6, 9) / 3_600_000), currency: 'EUR', amount: 50 },
      ]),
      countOrdersByStatus: vi.fn(async () => ({ failed: 2, refunded: 1 })),
      listActivePaidSubscriptions: vi.fn(async () => [
        { subscriptionId: 1, planType: 'premium', startSec: 0, endSec: 30 * 86_400, lastPaidAmount: 19 },
        { subscriptionId: 2, planType: 'student', startSec: 0, endSec: 365 * 86_400, lastPaidAmount: 90 },
      ]),
      countNewSubscriptions: vi.fn(async () => 1),
      countChurnedSubscriptions: vi.fn(async () => 0),
    },
    jobs: [
      { name: 'job-a', label: 'Job A', intervalSeconds: 60 },
      { name: 'job-b', label: 'Job B', intervalSeconds: 900 },
      { name: 'job-c', label: 'Job C', intervalSeconds: 3600 },
    ],
    slowThresholdMs: 200,
    now: () => NOW,
  };
}

describe('ObservabilityService.getObservability', () => {
  it('returns the contract shape with zero-filled hourly series for 24h', async () => {
    const service = new ObservabilityService(makeDeps());
    const data = await service.getObservability('24h');

    expect(data.range).toBe('24h');
    expect(data.bucket).toBe('hour');
    for (const series of [
      data.requests.series,
      data.database.series,
      data.pageViews.series,
      data.revenue.series,
    ]) {
      expect(series).toHaveLength(24);
    }
    expect(data.requests.series[23]).toEqual({ bucket: '2026-12-06T12:00:00.000Z', count: 10, errors: 1, p95Ms: 24.3 });
    expect(data.requests.series[0].count).toBe(0);
    expect(data.requests.total).toBe(10);
    expect(data.requests.errorRate).toBe(0.1);
    expect(data.requests.clientErrorRate).toBe(0.2);
    expect(data.requests.statusBreakdown).toEqual([
      { status: '2xx', count: 7 },
      { status: '3xx', count: 0 },
      { status: '4xx', count: 2 },
      { status: '5xx', count: 1 },
    ]);
    expect(data.requests.topRoutes[0]).toMatchObject({ method: 'GET', route: '/api/v1/x', count: 10, errors: 1, avgMs: 20 });

    expect(data.database).toMatchObject({ totalQueries: 4, avgMs: 10, slowCount: 1, slowThresholdMs: 200 });
    expect(data.database.topQueries[0]).toEqual({ fingerprint: 'select ? from `t`', count: 4, avgMs: 10, maxMs: 25, totalMs: 40 });
    expect(data.database.slowQueries).toHaveLength(1);

    const [a, b, c] = data.jobs.items;
    expect(a).toMatchObject({ lastStatus: 'failed', lastError: 'boom', succeeded: 3, failed: 1, lastDurationMs: 12 });
    expect(a.nextRunAt).toBe(new Date(NOW - 90_000 + 120_000).toISOString());
    expect(b).toMatchObject({ lastStatus: 'failed', lastDurationMs: null });
    expect(b.lastError).toMatch(/interrupted/);
    expect(c).toMatchObject({ lastStatus: 'never', lastRunAt: null, nextRunAt: null, intervalSeconds: 3600 });
    expect(data.jobs.totals).toEqual({ succeeded: 3, failed: 1 });
    expect(data.jobs.recentFailures[0]).toMatchObject({ name: 'job-a', label: 'Job A', error: 'boom' });

    expect(data.pageViews).toMatchObject({ total: 5, uniqueVisitors: 2 });
    expect(data.pageViews.topPages).toEqual([
      { path: '/dashboard', views: 3, visitors: 1 },
      { path: '/courses/:id', views: 2, visitors: 1 },
    ]);

    expect(data.revenue).toMatchObject({
      hasData: true,
      currency: 'USD',
      totalInRange: 19, // EUR row excluded: no mixed-currency sums
      mrr: 26.5, // 19 + 90/12
      activeSubscriptions: 2,
      failedPayments: 2,
      refunds: 1,
    });
    expect(data.revenue.series.find((p) => p.amount > 0)?.bucket).toBe('2026-12-06T09:00:00.000Z');
    expect(data.revenue.byPlan[0]).toEqual({ plan: 'premium', subscriptions: 1, mrr: 19 });
  });

  it('uses day buckets for 7d and 30d', async () => {
    const service = new ObservabilityService(makeDeps());
    const week = await service.getObservability('7d');
    expect(week.bucket).toBe('day');
    expect(week.requests.series).toHaveLength(7);
    expect(week.requests.series[6].bucket).toBe('2026-12-06T00:00:00.000Z');
    const month = await service.getObservability('30d');
    expect(month.pageViews.series).toHaveLength(30);
  });

  it('degrades a failing section to zeros instead of failing the request', async () => {
    const deps = makeDeps({
      readRequestBuckets: vi.fn(async () => {
        throw new Error('redis down');
      }),
    });
    const data = await new ObservabilityService(deps).getObservability('24h');
    expect(data.requests.total).toBe(0);
    expect(data.requests.series).toHaveLength(24);
    expect(data.database.totalQueries).toBe(4);
  });

  it('serves revenue from the 60s cache when present', async () => {
    const cached = { hasData: false, currency: 'USD', totalInRange: 0, mrr: 0, activeSubscriptions: 0, newSubscriptions: 0, churnedSubscriptions: 0, failedPayments: 0, refunds: 0, series: [], byPlan: [] };
    const deps = makeDeps({ getCachedJson: vi.fn(async () => cached) as never });
    const data = await new ObservabilityService(deps).getObservability('24h');
    expect(data.revenue).toEqual(cached);
    expect(deps.revenue.paidByHour).not.toHaveBeenCalled();
  });
});
