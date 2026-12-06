import {
  emptyHistogram,
  estimatePercentile,
  mergeHistogram,
  type TimeBucket,
} from '../../../shared/observability';
import type { QueryStatDto, RouteStatDto } from '../dto/observability.dto';

/**
 * Pure helpers that turn the raw Redis hashes written by the observability
 * recorders into dashboard aggregates. Kept free of I/O so they are unit
 * tested directly.
 */

export type RedisHash = Record<string, string>;

const num = (v: string | undefined): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Divides without ever producing NaN/Infinity (they serialize as `null`). */
export function safeDiv(a: number, b: number): number {
  return b > 0 && Number.isFinite(a) ? a / b : 0;
}

export function round(n: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round((Number.isFinite(n) ? n : 0) * f) / f;
}

function readHistogram(hash: RedisHash, prefix: string): number[] {
  const h = emptyHistogram();
  for (let i = 0; i < h.length; i += 1) {
    h[i] = num(hash[`${prefix}h${i}`]);
  }
  return h;
}

export interface RequestTotals {
  count: number;
  totalMs: number;
  status: { s2: number; s3: number; s4: number; s5: number };
  histogram: number[];
}

export function parseRequestTotals(hash: RedisHash | null | undefined): RequestTotals {
  const h = hash ?? {};
  return {
    count: num(h.c),
    totalMs: num(h.ms),
    status: { s2: num(h.s2), s3: num(h.s3), s4: num(h.s4), s5: num(h.s5) },
    histogram: readHistogram(h, ''),
  };
}

export function mergeRequestTotals(list: RequestTotals[]): RequestTotals {
  const out = parseRequestTotals({});
  for (const t of list) {
    out.count += t.count;
    out.totalMs += t.totalMs;
    out.status.s2 += t.status.s2;
    out.status.s3 += t.status.s3;
    out.status.s4 += t.status.s4;
    out.status.s5 += t.status.s5;
    mergeHistogram(out.histogram, t.histogram);
  }
  return out;
}

export interface RouteAggregate {
  count: number;
  errors5xx: number;
  errors4xx: number;
  totalMs: number;
  histogram: number[];
}

/**
 * Parses `{METHOD route}|{metric}` fields of one or more route hashes into a
 * merged map keyed by `METHOD route`.
 */
export function mergeRouteHashes(hashes: Array<RedisHash | null | undefined>): Map<string, RouteAggregate> {
  const routes = new Map<string, RouteAggregate>();
  for (const hash of hashes) {
    if (!hash) continue;
    for (const [field, value] of Object.entries(hash)) {
      const sep = field.lastIndexOf('|');
      if (sep <= 0) continue;
      const key = field.slice(0, sep);
      const metric = field.slice(sep + 1);
      let agg = routes.get(key);
      if (!agg) {
        agg = { count: 0, errors5xx: 0, errors4xx: 0, totalMs: 0, histogram: emptyHistogram() };
        routes.set(key, agg);
      }
      const n = num(value);
      if (metric === 'c') agg.count += n;
      else if (metric === 'ms') agg.totalMs += n;
      else if (metric === 'e5') agg.errors5xx += n;
      else if (metric === 'e4') agg.errors4xx += n;
      else if (metric.startsWith('h')) {
        const idx = Number(metric.slice(1));
        if (Number.isInteger(idx) && idx >= 0 && idx < agg.histogram.length) agg.histogram[idx] += n;
      }
    }
  }
  return routes;
}

export function toRouteStats(routes: Map<string, RouteAggregate>): RouteStatDto[] {
  const out: RouteStatDto[] = [];
  for (const [key, agg] of routes) {
    if (agg.count <= 0) continue;
    const space = key.indexOf(' ');
    out.push({
      method: space > 0 ? key.slice(0, space) : key,
      route: space > 0 ? key.slice(space + 1) : '',
      count: agg.count,
      errors: agg.errors5xx,
      avgMs: round(safeDiv(agg.totalMs, agg.count)),
      p95Ms: estimatePercentile(agg.histogram, 0.95),
    });
  }
  return out;
}

export function topRoutesByCount(stats: RouteStatDto[], limit = 10): RouteStatDto[] {
  return [...stats].sort((a, b) => b.count - a.count || b.p95Ms - a.p95Ms).slice(0, limit);
}

export function slowestRoutes(stats: RouteStatDto[], limit = 10, minRequests = 5): RouteStatDto[] {
  return stats
    .filter((s) => s.count >= minRequests)
    .sort((a, b) => b.p95Ms - a.p95Ms || b.avgMs - a.avgMs)
    .slice(0, limit);
}

export interface DbTotals {
  count: number;
  totalMs: number;
  slow: number;
  histogram: number[];
}

export function parseDbTotals(hash: RedisHash | null | undefined): DbTotals {
  const h = hash ?? {};
  return { count: num(h.c), totalMs: num(h.ms), slow: num(h.slow), histogram: readHistogram(h, '') };
}

export interface QueryAggregate {
  count: number;
  totalMs: number;
  maxMs: number;
}

/**
 * Merges per-bucket `{fpId}:c|ms` hashes and per-bucket max scores
 * (`fpId -> maxMs`) into one map keyed by fingerprint id.
 */
export function mergeQueryBuckets(
  hashes: Array<RedisHash | null | undefined>,
  maxes: Array<Record<string, number> | null | undefined>,
): Map<string, QueryAggregate> {
  const out = new Map<string, QueryAggregate>();
  const get = (id: string): QueryAggregate => {
    let agg = out.get(id);
    if (!agg) {
      agg = { count: 0, totalMs: 0, maxMs: 0 };
      out.set(id, agg);
    }
    return agg;
  };
  for (const hash of hashes) {
    if (!hash) continue;
    for (const [field, value] of Object.entries(hash)) {
      const sep = field.lastIndexOf(':');
      if (sep <= 0) continue;
      const id = field.slice(0, sep);
      const metric = field.slice(sep + 1);
      if (metric === 'c') get(id).count += num(value);
      else if (metric === 'ms') get(id).totalMs += num(value);
    }
  }
  for (const max of maxes) {
    if (!max) continue;
    for (const [id, ms] of Object.entries(max)) {
      const agg = get(id);
      if (ms > agg.maxMs) agg.maxMs = ms;
    }
  }
  return out;
}

export function toQueryStats(queries: Map<string, QueryAggregate>, texts: RedisHash): QueryStatDto[] {
  const out: QueryStatDto[] = [];
  for (const [id, agg] of queries) {
    if (agg.count <= 0) continue;
    out.push({
      fingerprint: texts[id] ?? '(fingerprint text expired)',
      count: agg.count,
      avgMs: round(safeDiv(agg.totalMs, agg.count)),
      maxMs: round(agg.maxMs),
      totalMs: round(agg.totalMs),
    });
  }
  return out;
}

/** Zero-filled series: one point per bucket, `pick` reads the bucket's value (or undefined). */
export function zeroFill<V, P>(
  buckets: TimeBucket[],
  values: Map<string, V>,
  pick: (bucket: TimeBucket, value: V | undefined) => P,
): P[] {
  return buckets.map((bucket) => pick(bucket, values.get(bucket.id)));
}

/** Top `limit` entries of a `key -> count` map, descending. */
export function topEntries(counts: Map<string, number>, limit: number): Array<[string, number]> {
  return [...counts.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit);
}

/**
 * Next scheduled run for an interval timer anchored at `anchor`, strictly
 * after `now`; falls back to `lastStartedAt + interval` without an anchor.
 */
export function computeNextRunAt(
  intervalMs: number,
  now: number,
  anchor: number | null,
  lastStartedAt: number | null,
): number | null {
  if (!(intervalMs > 0)) return null;
  if (anchor !== null && anchor > 0) {
    if (now < anchor) return anchor + intervalMs;
    return anchor + (Math.floor((now - anchor) / intervalMs) + 1) * intervalMs;
  }
  if (lastStartedAt !== null && lastStartedAt > 0) return lastStartedAt + intervalMs;
  return null;
}
