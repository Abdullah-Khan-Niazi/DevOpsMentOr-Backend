import { describe, expect, it } from 'vitest';
import {
  emptyHistogram,
  estimatePercentile,
  histogramBucketIndex,
  mergeHistogram,
} from '../../../src/shared/observability/latency-histogram';
import { buildBuckets, dayId, hourId } from '../../../src/shared/observability/time-buckets';

describe('latency histogram', () => {
  it('places durations into fixed buckets (upper bound inclusive)', () => {
    expect(histogramBucketIndex(0)).toBe(0);
    expect(histogramBucketIndex(5)).toBe(0);
    expect(histogramBucketIndex(5.1)).toBe(1);
    expect(histogramBucketIndex(100)).toBe(4);
    expect(histogramBucketIndex(5000)).toBe(9);
    expect(histogramBucketIndex(60_000)).toBe(10);
  });

  it('returns 0 for an empty histogram', () => {
    expect(estimatePercentile(emptyHistogram(), 0.95)).toBe(0);
  });

  it('interpolates inside the bucket that holds the rank', () => {
    const h = emptyHistogram();
    h[4] = 100; // all in (50, 100]
    expect(estimatePercentile(h, 0.5)).toBe(75);
    expect(estimatePercentile(h, 0.95)).toBe(97.5);
  });

  it('estimates p50/p95/p99 across buckets', () => {
    const h = emptyHistogram();
    h[0] = 90; // <=5ms
    h[6] = 9; // 250-500ms
    h[9] = 1; // 2500-5000ms
    expect(estimatePercentile(h, 0.5)).toBeLessThanOrEqual(5);
    const p95 = estimatePercentile(h, 0.95);
    expect(p95).toBeGreaterThan(250);
    expect(p95).toBeLessThanOrEqual(500);
    expect(estimatePercentile(h, 0.99)).toBeLessThanOrEqual(500);
    expect(estimatePercentile(h, 1)).toBe(5000);
  });

  it('reports the open-ended bucket as its lower bound', () => {
    const h = emptyHistogram();
    h[10] = 3;
    expect(estimatePercentile(h, 0.99)).toBe(5000);
  });

  it('merges histograms element-wise', () => {
    const a = emptyHistogram();
    const b = emptyHistogram();
    a[1] = 2;
    b[1] = 3;
    b[2] = 1;
    expect(mergeHistogram(a, b).slice(0, 3)).toEqual([0, 5, 1]);
  });
});

describe('time buckets', () => {
  const now = Date.UTC(2026, 11, 6, 12, 34, 56);

  it('formats UTC hour and day ids', () => {
    expect(hourId(now)).toBe('2026120612');
    expect(dayId(now)).toBe('20261206');
  });

  it('builds 24 contiguous hour buckets ending with the current hour', () => {
    const buckets = buildBuckets('hour', 24, now);
    expect(buckets).toHaveLength(24);
    expect(buckets[23].id).toBe('2026120612');
    expect(buckets[0].id).toBe('2026120513');
    expect(buckets[0].iso).toBe('2026-12-05T13:00:00.000Z');
  });

  it('builds day buckets across a month boundary', () => {
    const buckets = buildBuckets('day', 7, Date.UTC(2026, 2, 2, 1));
    expect(buckets.map((b) => b.id)).toEqual([
      '20260224',
      '20260225',
      '20260226',
      '20260227',
      '20260228',
      '20260301',
      '20260302',
    ]);
  });
});
