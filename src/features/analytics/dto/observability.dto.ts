/**
 * Response DTOs for `GET /admin/analytics/observability` (in-house
 * Hangfire + PostHog style dashboard). Every value is an aggregate; routes
 * are templates, SQL is a literal-free fingerprint and page paths are
 * normalized, so no PII is ever exposed.
 */

export type ObservabilityRange = '24h' | '7d' | '30d';
export type ObservabilityBucket = 'hour' | 'day';

export interface RouteStatDto {
  method: string;
  route: string;
  count: number;
  /** 5xx responses (consistent with `errorRate`). */
  errors: number;
  avgMs: number;
  p95Ms: number;
}

export interface RequestMetricsDto {
  total: number;
  /** 5xx share, 0..1. */
  errorRate: number;
  /** 4xx share, 0..1. */
  clientErrorRate: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  requestsPerMinute: number;
  series: Array<{ bucket: string; count: number; errors: number; p95Ms: number }>;
  statusBreakdown: Array<{ status: '2xx' | '3xx' | '4xx' | '5xx'; count: number }>;
  topRoutes: RouteStatDto[];
  slowestRoutes: RouteStatDto[];
}

export interface QueryStatDto {
  fingerprint: string;
  count: number;
  avgMs: number;
  maxMs: number;
  totalMs: number;
}

export interface DatabaseMetricsDto {
  totalQueries: number;
  avgMs: number;
  p95Ms: number;
  slowCount: number;
  slowThresholdMs: number;
  series: Array<{ bucket: string; count: number; avgMs: number }>;
  topQueries: QueryStatDto[];
  heaviestQueries: QueryStatDto[];
  slowQueries: Array<{ fingerprint: string; durationMs: number; at: string }>;
}

export type JobStatus = 'succeeded' | 'failed' | 'running' | 'never';

export interface JobItemDto {
  name: string;
  label: string;
  intervalSeconds: number;
  lastRunAt: string | null;
  lastDurationMs: number | null;
  lastStatus: JobStatus;
  lastError: string | null;
  nextRunAt: string | null;
  /** Runs in the selected range. */
  succeeded: number;
  failed: number;
}

export interface JobMetricsDto {
  items: JobItemDto[];
  recentFailures: Array<{ name: string; label: string; at: string; durationMs: number; error: string }>;
  totals: { succeeded: number; failed: number };
}

export interface PageViewMetricsDto {
  total: number;
  uniqueVisitors: number;
  series: Array<{ bucket: string; views: number; visitors: number }>;
  topPages: Array<{ path: string; views: number; visitors: number }>;
}

export interface RevenueMetricsDto {
  hasData: boolean;
  currency: string;
  totalInRange: number;
  mrr: number;
  activeSubscriptions: number;
  newSubscriptions: number;
  churnedSubscriptions: number;
  failedPayments: number;
  /** Count of orders refunded in the range. */
  refunds: number;
  series: Array<{ bucket: string; amount: number }>;
  byPlan: Array<{ plan: string; subscriptions: number; mrr: number }>;
}

export interface ObservabilityDto {
  range: ObservabilityRange;
  generatedAt: string;
  bucket: ObservabilityBucket;
  requests: RequestMetricsDto;
  database: DatabaseMetricsDto;
  jobs: JobMetricsDto;
  pageViews: PageViewMetricsDto;
  revenue: RevenueMetricsDto;
}

/** `POST /telemetry/pageviews` result. */
export interface PageViewIngestResultDto {
  accepted: number;
}
