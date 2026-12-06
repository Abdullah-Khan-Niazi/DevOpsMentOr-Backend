import { env } from '../../../app/config';
import { logger } from '../../../shared/logger';
import {
  buildBuckets,
  dbMetrics,
  estimatePercentile,
  mergeHistogram,
  emptyHistogram,
  OBS_JOB_NAMES,
  OBS_SLOW_QUERY_LIST_MAX,
  OBS_JOB_FAILURES_LIST_MAX,
  obsKeys,
  shortHash,
  type TimeBucket,
} from '../../../shared/observability';
import { DAY_MS, HOUR_MS, dayId, hourId } from '../../../shared/observability/time-buckets';
import { planService } from '../../billing/services/plan.service';
import type {
  DatabaseMetricsDto,
  JobItemDto,
  JobMetricsDto,
  JobStatus,
  ObservabilityBucket,
  ObservabilityDto,
  ObservabilityRange,
  PageViewMetricsDto,
  RequestMetricsDto,
  RevenueMetricsDto,
} from '../dto/observability.dto';
import {
  observabilityRepository,
  type ObservabilityRepository,
} from '../repositories/observability.repository';
import { revenueRepository, type IRevenueRepository } from '../repositories/revenue.repository';
import {
  computeNextRunAt,
  mergeQueryBuckets,
  mergeRequestTotals,
  mergeRouteHashes,
  parseDbTotals,
  parseRequestTotals,
  round,
  safeDiv,
  slowestRoutes,
  toQueryStats,
  toRouteStats,
  topEntries,
  topRoutesByCount,
  zeroFill,
} from './observability.aggregation';

const RANGE_SPEC: Record<ObservabilityRange, { bucket: ObservabilityBucket; count: number }> = {
  '24h': { bucket: 'hour', count: 24 },
  '7d': { bucket: 'day', count: 7 },
  '30d': { bucket: 'day', count: 30 },
};

const REVENUE_CACHE_TTL_SECONDS = 60;

export interface JobCatalogEntry {
  name: string;
  label: string;
  intervalSeconds: number;
}

function defaultJobCatalog(): JobCatalogEntry[] {
  return [
    {
      name: OBS_JOB_NAMES.LAB_TTL_MONITOR,
      label: 'Lab TTL monitor',
      intervalSeconds: env.LAB_TTL_MONITOR_INTERVAL_SECONDS,
    },
    {
      name: OBS_JOB_NAMES.LEADERBOARD_COMPUTATION,
      label: 'Leaderboard computation',
      intervalSeconds: env.LEADERBOARD_RECOMPUTE_INTERVAL_MINUTES * 60,
    },
    {
      name: OBS_JOB_NAMES.SUBSCRIPTION_EXPIRY,
      label: 'Subscription expiry',
      intervalSeconds: env.SUBSCRIPTION_EXPIRY_CHECK_INTERVAL_HOURS * 3600,
    },
  ];
}

export interface ObservabilityServiceDeps {
  metrics: Pick<
    ObservabilityRepository,
    | 'readRequestBuckets'
    | 'readDbBuckets'
    | 'readJobs'
    | 'instancesAlive'
    | 'readPageViewBuckets'
    | 'countPathVisitors'
    | 'getCachedJson'
    | 'setCachedJson'
  >;
  revenue: IRevenueRepository;
  jobs: JobCatalogEntry[];
  slowThresholdMs: number;
  now: () => number;
}

function defaultDeps(): ObservabilityServiceDeps {
  return {
    metrics: observabilityRepository,
    revenue: revenueRepository,
    jobs: defaultJobCatalog(),
    slowThresholdMs: dbMetrics.slowThresholdMs,
    now: Date.now,
  };
}

const num = (v: string | undefined): number | null => {
  if (v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Builds the in-house observability dashboard (requests, DB queries, jobs,
 * page views, revenue). Each section degrades to zeros if its source is
 * unavailable so one outage never blanks the whole page.
 */
export class ObservabilityService {
  constructor(private readonly deps: ObservabilityServiceDeps = defaultDeps()) {}

  async getObservability(range: ObservabilityRange): Promise<ObservabilityDto> {
    const now = this.deps.now();
    const spec = RANGE_SPEC[range];
    const buckets = buildBuckets(spec.bucket, spec.count, now);

    const [requests, database, jobs, pageViews, revenue] = await Promise.all([
      this.section('requests', () => this.getRequests(buckets, now), () => this.emptyRequests(buckets)),
      this.section('database', () => this.getDatabase(buckets), () => this.emptyDatabase(buckets)),
      this.section('jobs', () => this.getJobs(buckets, now), () => this.emptyJobs()),
      this.section('pageViews', () => this.getPageViews(buckets), () => this.emptyPageViews(buckets)),
      this.section('revenue', () => this.getRevenue(range, spec.bucket, buckets, now), () =>
        this.emptyRevenue(buckets),
      ),
    ]);

    return {
      range,
      generatedAt: new Date(now).toISOString(),
      bucket: spec.bucket,
      requests,
      database,
      jobs,
      pageViews,
      revenue,
    };
  }

  private async section<T>(name: string, load: () => Promise<T>, fallback: () => T): Promise<T> {
    try {
      return await load();
    } catch (err) {
      logger.warn({ err, section: name }, 'Observability section unavailable; returning zeros');
      return fallback();
    }
  }

  // ─── Requests ──────────────────────────────────────────────────────────────

  async getRequests(buckets: TimeBucket[], now: number): Promise<RequestMetricsDto> {
    const raw = await this.deps.metrics.readRequestBuckets(buckets.map((b) => b.id));
    const perBucket = raw.totals.map(parseRequestTotals);
    const totals = mergeRequestTotals(perBucket);
    const byId = new Map(buckets.map((b, i) => [b.id, perBucket[i]]));
    const routeStats = toRouteStats(mergeRouteHashes(raw.routes));
    const minutes = Math.max(1, (now - buckets[0].start) / 60_000);

    return {
      total: totals.count,
      errorRate: round(safeDiv(totals.status.s5, totals.count), 4),
      clientErrorRate: round(safeDiv(totals.status.s4, totals.count), 4),
      p50Ms: estimatePercentile(totals.histogram, 0.5),
      p95Ms: estimatePercentile(totals.histogram, 0.95),
      p99Ms: estimatePercentile(totals.histogram, 0.99),
      requestsPerMinute: round(safeDiv(totals.count, minutes), 2),
      series: zeroFill(buckets, byId, (b, t) => ({
        bucket: b.iso,
        count: t?.count ?? 0,
        errors: t?.status.s5 ?? 0,
        p95Ms: t ? estimatePercentile(t.histogram, 0.95) : 0,
      })),
      statusBreakdown: [
        { status: '2xx', count: totals.status.s2 },
        { status: '3xx', count: totals.status.s3 },
        { status: '4xx', count: totals.status.s4 },
        { status: '5xx', count: totals.status.s5 },
      ],
      topRoutes: topRoutesByCount(routeStats),
      slowestRoutes: slowestRoutes(routeStats),
    };
  }

  private emptyRequests(buckets: TimeBucket[]): RequestMetricsDto {
    return {
      total: 0,
      errorRate: 0,
      clientErrorRate: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      requestsPerMinute: 0,
      series: buckets.map((b) => ({ bucket: b.iso, count: 0, errors: 0, p95Ms: 0 })),
      statusBreakdown: (['2xx', '3xx', '4xx', '5xx'] as const).map((status) => ({ status, count: 0 })),
      topRoutes: [],
      slowestRoutes: [],
    };
  }

  // ─── Database ──────────────────────────────────────────────────────────────

  async getDatabase(buckets: TimeBucket[]): Promise<DatabaseMetricsDto> {
    const raw = await this.deps.metrics.readDbBuckets(
      buckets.map((b) => b.id),
      OBS_SLOW_QUERY_LIST_MAX,
    );
    const perBucket = raw.totals.map(parseDbTotals);
    const byId = new Map(buckets.map((b, i) => [b.id, perBucket[i]]));
    let count = 0;
    let totalMs = 0;
    let slow = 0;
    const histogram = emptyHistogram();
    for (const t of perBucket) {
      count += t.count;
      totalMs += t.totalMs;
      slow += t.slow;
      mergeHistogram(histogram, t.histogram);
    }
    const queryStats = toQueryStats(mergeQueryBuckets(raw.queries, raw.maxes), raw.fingerprintTexts);
    const rangeStart = buckets[0].start;
    const slowQueries: DatabaseMetricsDto['slowQueries'] = [];
    for (const item of raw.slowList) {
      if (slowQueries.length >= 20) break;
      try {
        const parsed = JSON.parse(item) as { fingerprint?: string; durationMs?: number; at?: string };
        if (!parsed.at || Date.parse(parsed.at) < rangeStart) continue;
        slowQueries.push({
          fingerprint: String(parsed.fingerprint ?? ''),
          durationMs: Number(parsed.durationMs) || 0,
          at: parsed.at,
        });
      } catch {
        // skip malformed entries
      }
    }

    return {
      totalQueries: count,
      avgMs: round(safeDiv(totalMs, count)),
      p95Ms: estimatePercentile(histogram, 0.95),
      slowCount: slow,
      slowThresholdMs: this.deps.slowThresholdMs,
      series: zeroFill(buckets, byId, (b, t) => ({
        bucket: b.iso,
        count: t?.count ?? 0,
        avgMs: t ? round(safeDiv(t.totalMs, t.count)) : 0,
      })),
      topQueries: [...queryStats].sort((a, b) => b.count - a.count || b.totalMs - a.totalMs).slice(0, 10),
      heaviestQueries: [...queryStats].sort((a, b) => b.totalMs - a.totalMs).slice(0, 10),
      slowQueries,
    };
  }

  private emptyDatabase(buckets: TimeBucket[]): DatabaseMetricsDto {
    return {
      totalQueries: 0,
      avgMs: 0,
      p95Ms: 0,
      slowCount: 0,
      slowThresholdMs: this.deps.slowThresholdMs,
      series: buckets.map((b) => ({ bucket: b.iso, count: 0, avgMs: 0 })),
      topQueries: [],
      heaviestQueries: [],
      slowQueries: [],
    };
  }

  // ─── Jobs ──────────────────────────────────────────────────────────────────

  async getJobs(buckets: TimeBucket[], now: number): Promise<JobMetricsDto> {
    const catalog = this.deps.jobs;
    const raw = await this.deps.metrics.readJobs(
      catalog.map((j) => j.name),
      buckets.map((b) => b.id),
      OBS_JOB_FAILURES_LIST_MAX,
    );
    const labels = new Map(catalog.map((j) => [j.name, j.label]));
    const totals = { succeeded: 0, failed: 0 };

    // A run left `running` by a process that has since exited (crash, deploy,
    // dev hot reload) would otherwise show as running forever.
    const runningInstances = raw.states.map((s) => (s.lastStatus === 'running' ? s.instance ?? '' : ''));
    const toCheck = [...new Set(runningInstances.filter((id) => id.length > 0))];
    const alive = new Map<string, boolean>();
    if (toCheck.length > 0) {
      const flags = await this.deps.metrics.instancesAlive(toCheck).catch(() => toCheck.map(() => true));
      toCheck.forEach((id, i) => alive.set(id, flags[i] ?? true));
    }

    const items: JobItemDto[] = catalog.map((job, i) => {
      const state = raw.states[i] ?? {};
      let succeeded = 0;
      let failed = 0;
      for (const counts of raw.counts) {
        succeeded += Number(counts[`${job.name}:ok`]) || 0;
        failed += Number(counts[`${job.name}:fail`]) || 0;
      }
      totals.succeeded += succeeded;
      totals.failed += failed;

      const intervalMs = num(state.intervalMs) ?? job.intervalSeconds * 1000;
      const lastStartedAt = num(state.lastStartedAt);
      const interrupted =
        state.lastStatus === 'running' && (!state.instance || alive.get(state.instance) === false);
      const status = interrupted ? 'failed' : state.lastStatus;
      const lastStatus: JobStatus =
        status === 'succeeded' || status === 'failed' || status === 'running' ? status : 'never';
      const nextRunAt = computeNextRunAt(intervalMs, now, num(state.scheduledAt), lastStartedAt);

      return {
        name: job.name,
        label: job.label,
        intervalSeconds: Math.round(intervalMs / 1000),
        lastRunAt: lastStartedAt !== null ? new Date(lastStartedAt).toISOString() : null,
        lastDurationMs: lastStatus === 'running' || interrupted ? null : num(state.lastDurationMs),
        lastStatus,
        lastError: interrupted
          ? 'Run interrupted: the process exited before the run completed.'
          : lastStatus === 'failed' && state.lastError
            ? state.lastError
            : null,
        nextRunAt: nextRunAt !== null ? new Date(nextRunAt).toISOString() : null,
        succeeded,
        failed,
      };
    });

    const rangeStart = buckets[0].start;
    const recentFailures: JobMetricsDto['recentFailures'] = [];
    for (const item of raw.failures) {
      if (recentFailures.length >= 20) break;
      try {
        const parsed = JSON.parse(item) as { name?: string; at?: string; durationMs?: number; error?: string };
        if (!parsed.name || !parsed.at || Date.parse(parsed.at) < rangeStart) continue;
        recentFailures.push({
          name: parsed.name,
          label: labels.get(parsed.name) ?? parsed.name,
          at: parsed.at,
          durationMs: Number(parsed.durationMs) || 0,
          error: String(parsed.error ?? ''),
        });
      } catch {
        // skip malformed entries
      }
    }

    return { items, recentFailures, totals };
  }

  private emptyJobs(): JobMetricsDto {
    return {
      items: this.deps.jobs.map((job) => ({
        name: job.name,
        label: job.label,
        intervalSeconds: job.intervalSeconds,
        lastRunAt: null,
        lastDurationMs: null,
        lastStatus: 'never',
        lastError: null,
        nextRunAt: null,
        succeeded: 0,
        failed: 0,
      })),
      recentFailures: [],
      totals: { succeeded: 0, failed: 0 },
    };
  }

  // ─── Page views ────────────────────────────────────────────────────────────

  async getPageViews(buckets: TimeBucket[]): Promise<PageViewMetricsDto> {
    const periods = buckets.map((b) => b.id);
    const raw = await this.deps.metrics.readPageViewBuckets(periods);
    const pathCounts = new Map<string, number>();
    for (const hash of raw.paths) {
      for (const [path, n] of Object.entries(hash)) {
        pathCounts.set(path, (pathCounts.get(path) ?? 0) + (Number(n) || 0));
      }
    }
    const top = topEntries(pathCounts, 15);
    const visitors = await this.deps.metrics.countPathVisitors(
      periods,
      top.map(([path]) => shortHash(path)),
    );
    const byId = new Map(buckets.map((b, i) => [b.id, { views: raw.totals[i], visitors: raw.visitors[i] }]));

    return {
      total: raw.totals.reduce((sum, n) => sum + n, 0),
      uniqueVisitors: raw.uniqueVisitors,
      series: zeroFill(buckets, byId, (b, v) => ({
        bucket: b.iso,
        views: v?.views ?? 0,
        visitors: v?.visitors ?? 0,
      })),
      topPages: top.map(([path, views], i) => ({ path, views, visitors: visitors[i] ?? 0 })),
    };
  }

  private emptyPageViews(buckets: TimeBucket[]): PageViewMetricsDto {
    return {
      total: 0,
      uniqueVisitors: 0,
      series: buckets.map((b) => ({ bucket: b.iso, views: 0, visitors: 0 })),
      topPages: [],
    };
  }

  // ─── Revenue ───────────────────────────────────────────────────────────────

  async getRevenue(
    range: ObservabilityRange,
    granularity: ObservabilityBucket,
    buckets: TimeBucket[],
    now: number,
  ): Promise<RevenueMetricsDto> {
    const cacheKey = obsKeys.revenueCache(range);
    const cached = await this.deps.metrics.getCachedJson<RevenueMetricsDto>(cacheKey).catch(() => null);
    if (cached) return cached;

    const fromSec = Math.floor(buckets[0].start / 1000);
    const toSec = Math.ceil(now / 1000) + 1;
    const repo = this.deps.revenue;
    const [hasData, currencyRaw, paid, statusCounts, active, newSubs, churned] = await Promise.all([
      repo.hasAnyBillingData(),
      repo.mostCommonCurrency(),
      repo.paidByHour(fromSec, toSec),
      repo.countOrdersByStatus(fromSec, toSec),
      repo.listActivePaidSubscriptions(),
      repo.countNewSubscriptions(fromSec, toSec),
      repo.countChurnedSubscriptions(fromSec, toSec),
    ]);
    const currency = currencyRaw ?? 'USD';

    // Mixed currencies are never summed: totals use the dominant currency only.
    const amounts = new Map<string, number>();
    let totalInRange = 0;
    for (const row of paid) {
      if (row.currency !== currency) continue;
      const startMs = row.hour * HOUR_MS;
      const id = granularity === 'hour' ? hourId(startMs) : dayId(startMs);
      amounts.set(id, (amounts.get(id) ?? 0) + row.amount);
      totalInRange += row.amount;
    }

    const plans = new Map<string, { subscriptions: number; mrr: number }>();
    let mrr = 0;
    for (const sub of active) {
      const monthly = monthlyValue(sub);
      mrr += monthly;
      const entry = plans.get(sub.planType) ?? { subscriptions: 0, mrr: 0 };
      entry.subscriptions += 1;
      entry.mrr += monthly;
      plans.set(sub.planType, entry);
    }

    const result: RevenueMetricsDto = {
      hasData,
      currency,
      totalInRange: round(totalInRange, 2),
      mrr: round(mrr, 2),
      activeSubscriptions: active.length,
      newSubscriptions: newSubs,
      churnedSubscriptions: churned,
      failedPayments: statusCounts.failed,
      refunds: statusCounts.refunded,
      series: zeroFill(buckets, amounts, (b, amount) => ({ bucket: b.iso, amount: round(amount ?? 0, 2) })),
      byPlan: [...plans.entries()]
        .map(([plan, v]) => ({ plan, subscriptions: v.subscriptions, mrr: round(v.mrr, 2) }))
        .sort((a, b) => b.mrr - a.mrr || b.subscriptions - a.subscriptions),
    };

    await this.deps.metrics.setCachedJson(cacheKey, result, REVENUE_CACHE_TTL_SECONDS).catch(() => undefined);
    return result;
  }

  private emptyRevenue(buckets: TimeBucket[]): RevenueMetricsDto {
    return {
      hasData: false,
      currency: 'USD',
      totalInRange: 0,
      mrr: 0,
      activeSubscriptions: 0,
      newSubscriptions: 0,
      churnedSubscriptions: 0,
      failedPayments: 0,
      refunds: 0,
      series: buckets.map((b) => ({ bucket: b.iso, amount: 0 })),
      byPlan: [],
    };
  }
}

/**
 * Monthly recurring value of one active subscription. `subscriptions` stores
 * no price or cycle, so the cycle is inferred from the period length (> 45
 * days = annual) and the price is the latest paid order's `final_amount`,
 * falling back to the static plan catalog price for that cycle.
 */
export function monthlyValue(sub: {
  planType: string;
  startSec: number | null;
  endSec: number | null;
  lastPaidAmount: number | null;
}): number {
  const periodDays =
    sub.startSec !== null && sub.endSec !== null ? (sub.endSec - sub.startSec) / (DAY_MS / 1000) : 0;
  const annual = periodDays > 45;
  let price = sub.lastPaidAmount;
  if (price === null) {
    try {
      price = planService.resolvePrice(
        sub.planType as Parameters<typeof planService.resolvePrice>[0],
        annual ? 'annual' : 'monthly',
      );
    } catch {
      price = 0;
    }
  }
  return annual ? price / 12 : price;
}

export const observabilityService = new ObservabilityService();
