import { emptyHistogram, histogramBucketIndex } from './latency-histogram';
import { OBS_BUCKET_TTL_SECONDS, obsKeys } from './observability.constants';
import { execQuietly, type ObsRedis } from './obs-redis';
import { hourId } from './time-buckets';

interface RouteAggregate {
  count: number;
  errors5xx: number;
  errors4xx: number;
  totalMs: number;
  histogram: number[];
}

interface HourAggregate {
  count: number;
  totalMs: number;
  statusClasses: Record<'2' | '3' | '4' | '5', number>;
  histogram: number[];
  routes: Map<string, RouteAggregate>;
}

const KNOWN_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function newHour(): HourAggregate {
  return {
    count: 0,
    totalMs: 0,
    statusClasses: { '2': 0, '3': 0, '4': 0, '5': 0 },
    histogram: emptyHistogram(),
    routes: new Map(),
  };
}

/**
 * Aggregates finished HTTP requests in memory (per UTC hour) and flushes the
 * deltas to Redis with HINCRBY into both the hour and the day bucket.
 * Recording is O(1) and allocation-light; Redis is only touched by `flush`.
 */
export class RequestMetricsRecorder {
  private pending = new Map<string, HourAggregate>();
  private flushing: Promise<void> | null = null;

  constructor(private readonly redis: () => ObsRedis) {}

  record(method: string, route: string, statusCode: number, durationMs: number, at = Date.now()): void {
    const hour = hourId(at);
    let agg = this.pending.get(hour);
    if (!agg) {
      agg = newHour();
      this.pending.set(hour, agg);
    }
    const ms = Math.max(0, durationMs);
    const bucket = histogramBucketIndex(ms);
    const cls = String(Math.floor(statusCode / 100)) as '2' | '3' | '4' | '5';
    agg.count += 1;
    agg.totalMs += ms;
    agg.histogram[bucket] += 1;
    if (cls in agg.statusClasses) {
      agg.statusClasses[cls] += 1;
    }

    const m = method.toUpperCase();
    const key = `${KNOWN_METHODS.has(m) ? m : 'OTHER'} ${route}`;
    let routeAgg = agg.routes.get(key);
    if (!routeAgg) {
      routeAgg = { count: 0, errors5xx: 0, errors4xx: 0, totalMs: 0, histogram: emptyHistogram() };
      agg.routes.set(key, routeAgg);
    }
    routeAgg.count += 1;
    routeAgg.totalMs += ms;
    routeAgg.histogram[bucket] += 1;
    if (statusCode >= 500) routeAgg.errors5xx += 1;
    else if (statusCode >= 400) routeAgg.errors4xx += 1;
  }

  /** Number of hours with unflushed data (tests/diagnostics). */
  pendingHours(): number {
    return this.pending.size;
  }

  /** Writes and clears the pending aggregates. Concurrent calls join. */
  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.doFlush().finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    if (this.pending.size === 0) {
      return;
    }
    const batch = this.pending;
    this.pending = new Map();

    const pipeline = this.redis().pipeline();
    const touched = new Set<string>();
    for (const [hour, agg] of batch) {
      for (const period of [hour, hour.slice(0, 8)]) {
        const totalsKey = obsKeys.requestTotals(period);
        const routesKey = obsKeys.requestRoutes(period);
        touched.add(totalsKey);
        touched.add(routesKey);
        pipeline.hincrby(totalsKey, 'c', agg.count);
        pipeline.hincrbyfloat(totalsKey, 'ms', round1(agg.totalMs));
        for (const [cls, n] of Object.entries(agg.statusClasses)) {
          if (n > 0) pipeline.hincrby(totalsKey, `s${cls}`, n);
        }
        agg.histogram.forEach((n, i) => {
          if (n > 0) pipeline.hincrby(totalsKey, `h${i}`, n);
        });
        for (const [route, r] of agg.routes) {
          pipeline.hincrby(routesKey, `${route}|c`, r.count);
          pipeline.hincrbyfloat(routesKey, `${route}|ms`, round1(r.totalMs));
          if (r.errors5xx > 0) pipeline.hincrby(routesKey, `${route}|e5`, r.errors5xx);
          if (r.errors4xx > 0) pipeline.hincrby(routesKey, `${route}|e4`, r.errors4xx);
          r.histogram.forEach((n, i) => {
            if (n > 0) pipeline.hincrby(routesKey, `${route}|h${i}`, n);
          });
        }
      }
    }
    for (const key of touched) {
      pipeline.expire(key, OBS_BUCKET_TTL_SECONDS);
    }
    await execQuietly(pipeline, 'request-metrics');
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
