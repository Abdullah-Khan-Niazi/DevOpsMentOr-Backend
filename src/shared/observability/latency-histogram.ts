import { LATENCY_BUCKETS_MS } from './observability.constants';

/** Index of the histogram bucket a duration falls into (upper bound inclusive). */
export function histogramBucketIndex(durationMs: number): number {
  for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) {
    if (durationMs <= LATENCY_BUCKETS_MS[i]) {
      return i;
    }
  }
  return LATENCY_BUCKETS_MS.length - 1;
}

export function emptyHistogram(): number[] {
  return new Array<number>(LATENCY_BUCKETS_MS.length).fill(0);
}

/** Adds `source` into `target` in place and returns `target`. */
export function mergeHistogram(target: number[], source: readonly number[]): number[] {
  for (let i = 0; i < target.length; i += 1) {
    target[i] += source[i] ?? 0;
  }
  return target;
}

/**
 * Estimates the `q`-quantile (0..1) from bucket counts by linear
 * interpolation inside the bucket that holds the target rank. The open-ended
 * last bucket reports its lower bound (the largest finite edge), so a
 * percentile beyond 5000ms reads as 5000. Returns 0 for an empty histogram.
 */
export function estimatePercentile(histogram: readonly number[], q: number): number {
  const total = histogram.reduce((sum, n) => sum + n, 0);
  if (total <= 0) {
    return 0;
  }
  const rank = Math.min(Math.max(q, 0), 1) * total;
  let cumulative = 0;
  for (let i = 0; i < histogram.length; i += 1) {
    const count = histogram[i] ?? 0;
    if (count <= 0) {
      continue;
    }
    if (cumulative + count >= rank) {
      const lower = i === 0 ? 0 : LATENCY_BUCKETS_MS[i - 1];
      const upper = LATENCY_BUCKETS_MS[i];
      if (!Number.isFinite(upper)) {
        return lower;
      }
      const fraction = (rank - cumulative) / count;
      return Math.round((lower + (upper - lower) * fraction) * 10) / 10;
    }
    cumulative += count;
  }
  const lastFinite = LATENCY_BUCKETS_MS[LATENCY_BUCKETS_MS.length - 2];
  return lastFinite;
}
