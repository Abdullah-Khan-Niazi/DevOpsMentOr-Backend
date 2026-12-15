import { describe, expect, it } from 'vitest';
import { fillActivityTrend } from '../../../src/features/analytics/services/activity-trend';
import {
  buildFunnel,
  applyMeasuredRequestHealth,
  buildUserSegmentation,
  percentagesSummingTo100,
} from '../../../src/features/admin/repositories/admin-dashboard.metrics';

describe('percentagesSummingTo100', () => {
  it('always sums to exactly 100', () => {
    expect(percentagesSummingTo100([3, 5, 5, 1, 1]).reduce((a, b) => a + b, 0)).toBe(100);
    expect(percentagesSummingTo100([1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(100);
  });

  it('returns zeros for an empty population', () => {
    expect(percentagesSummingTo100([0, 0])).toEqual([0, 0]);
  });
});

describe('buildUserSegmentation', () => {
  it('buckets by primary role so counts add up to the total users', () => {
    const rows = [
      { rank: 1, value: 1 },
      { rank: '2', value: '5' },
      { rank: 3, value: 3 },
      { rank: 4, value: 4 },
      { rank: 5, value: 1 },
      { rank: null, value: 1 },
    ];
    const result = buildUserSegmentation(rows);
    expect(result.reduce((sum, s) => sum + s.count, 0)).toBe(15);
    expect(result.reduce((sum, s) => sum + s.percentage, 0)).toBe(100);
    expect(result.map((s) => s.segment)).toContain('Professors');
    expect(result.map((s) => s.segment)).toContain('Guests');
  });

  it('omits empty segments', () => {
    const result = buildUserSegmentation([{ rank: 5, value: 2 }]);
    expect(result).toEqual([{ segment: 'Individual Learners', count: 2, percentage: 100 }]);
  });
});

describe('buildFunnel', () => {
  it('never grows from one stage to the next', () => {
    const funnel = buildFunnel({
      registrations: 15,
      learners: 4,
      labPractitioners: 6,
      certified: 2,
    });
    const counts = funnel.map((f) => f.count);
    expect(counts).toEqual([15, 4, 4, 2]);
    for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeLessThanOrEqual(counts[i - 1]!);
  });

  it('reports percentages of registrations and handles zero users', () => {
    expect(
      buildFunnel({ registrations: 10, learners: 5, labPractitioners: 1, certified: 0 }).map(
        (f) => f.percentage,
      ),
    ).toEqual([100, 50, 10, 0]);
    expect(
      buildFunnel({ registrations: 0, learners: 3, labPractitioners: 1, certified: 1 }).map(
        (f) => f.percentage,
      ),
    ).toEqual([0, 0, 0, 0]);
  });
});

describe('applyMeasuredRequestHealth', () => {
  const base = {
    status: 'OPERATIONAL' as const,
    responseSuccessRate: 100,
    avgLatencyMs: 0,
    requestsObserved: 0,
    uptimeSeconds: 5,
  };

  it('uses measured error rate and median latency', () => {
    const out = applyMeasuredRequestHealth(base, { total: 200, errorRate: 0.015, p50Ms: 26.5 });
    expect(out).toMatchObject({
      responseSuccessRate: 98.5,
      avgLatencyMs: 27,
      requestsObserved: 200,
      uptimeSeconds: 5,
    });
  });

  it('reports nothing measured instead of inventing numbers when there is no traffic', () => {
    expect(
      applyMeasuredRequestHealth(base, { total: 0, errorRate: 0, p50Ms: 0 }).requestsObserved,
    ).toBe(0);
    expect(applyMeasuredRequestHealth(base, null).requestsObserved).toBe(0);
  });
});

describe('fillActivityTrend', () => {
  const now = Date.UTC(2026, 11, 12, 15, 0, 0);

  it('returns one numeric point per day, zero-filling quiet days', () => {
    const out = fillActivityTrend(
      [
        {
          date: '2026-12-10T00:00:00.000Z',
          activeUsers: 2,
          newSignups: 2,
          courseCompletions: 0,
          pointsAwarded: '60',
        },
      ],
      4,
      now,
    );
    expect(out.map((p) => p.date.slice(0, 10))).toEqual([
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
    ]);
    expect(out[1]).toMatchObject({ activeUsers: 2, pointsAwarded: 60 });
    expect(out[0]).toMatchObject({ activeUsers: 0, pointsAwarded: 0 });
  });
});
