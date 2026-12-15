import type { RequestMetricsDto } from '../../analytics/dto/observability.dto';
import type { FunnelStageDto, SystemTelemetryDto, UserSegmentationItemDto } from '../dto/admin.dto';

/**
 * Primary-role buckets for the dashboard role pie. Each user lands in exactly one
 * bucket (the highest-ranked role they hold) so the segments always add up to the
 * total user count, unlike raw role-assignment counts where multi-role users are
 * counted twice. Rank order is the SQL `CASE` in the repository.
 */
export const PRIMARY_ROLE_SEGMENTS = [
  { rank: 1, segment: 'Platform Admins' },
  { rank: 2, segment: 'Organization Admins' },
  { rank: 3, segment: 'Professors' },
  { rank: 4, segment: 'University Students' },
  { rank: 5, segment: 'Individual Learners' },
  { rank: 6, segment: 'Guests' },
] as const;

/** Largest-remainder rounding so the displayed percentages always sum to 100. */
export function percentagesSummingTo100(counts: number[]): number[] {
  const total = counts.reduce((sum, c) => sum + c, 0);
  if (total <= 0) return counts.map(() => 0);
  const exact = counts.map((c) => (c / total) * 100);
  const floors = exact.map((v) => Math.floor(v));
  let remaining = 100 - floors.reduce((sum, v) => sum + v, 0);
  const order = exact
    .map((v, index) => ({ index, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  for (const { index } of order) {
    if (remaining <= 0) break;
    floors[index] = (floors[index] ?? 0) + 1;
    remaining -= 1;
  }
  return floors;
}

/** Builds the pie segments from `{ rank, value }` rows (one row per primary-role rank). */
export function buildUserSegmentation(
  rows: ReadonlyArray<{ rank: number | string | null; value: number | string }>,
): UserSegmentationItemDto[] {
  const byRank = new Map<number, number>();
  for (const row of rows) {
    const rank = Number(row.rank ?? 6);
    byRank.set(rank, (byRank.get(rank) ?? 0) + Number(row.value));
  }
  const counts = PRIMARY_ROLE_SEGMENTS.map((s) => byRank.get(s.rank) ?? 0);
  const percentages = percentagesSummingTo100(counts);
  return PRIMARY_ROLE_SEGMENTS.map((s, i) => ({
    segment: s.segment,
    count: counts[i] ?? 0,
    percentage: percentages[i] ?? 0,
  })).filter((item) => item.count > 0);
}

/**
 * Learner funnel: every stage is a subset of the previous one, so counts never grow
 * and percentages are relative to registrations. `learners` is anyone with learning
 * activity (progress, a lab session or a certificate), so a lab practitioner or a
 * certificate holder is always also counted as a learner.
 */
export function buildFunnel(input: {
  registrations: number;
  learners: number;
  labPractitioners: number;
  certified: number;
}): FunnelStageDto[] {
  const registrations = Math.max(0, input.registrations);
  const learners = Math.min(registrations, Math.max(0, input.learners));
  const labs = Math.min(learners, Math.max(0, input.labPractitioners));
  const certified = Math.min(labs, Math.max(0, input.certified));
  const pct = (n: number) => (registrations === 0 ? 0 : Math.round((n / registrations) * 100));
  return [
    { stage: 'Platform Registrations', count: registrations, percentage: registrations === 0 ? 0 : 100 },
    { stage: 'Curriculum Learners', count: learners, percentage: pct(learners) },
    { stage: 'Lab Practitioners', count: labs, percentage: pct(labs) },
    { stage: 'Certified Graduates', count: certified, percentage: pct(certified) },
  ];
}

/** Overlays measured 24 h request health on the dashboard telemetry (no invented numbers). */
export function applyMeasuredRequestHealth(
  telemetry: SystemTelemetryDto,
  requests: Pick<RequestMetricsDto, 'total' | 'errorRate' | 'p50Ms'> | null,
): SystemTelemetryDto {
  if (!requests || requests.total <= 0) {
    return { ...telemetry, responseSuccessRate: 100, avgLatencyMs: 0, requestsObserved: 0 };
  }
  const successRate = Math.min(100, Math.max(0, (1 - requests.errorRate) * 100));
  return {
    ...telemetry,
    responseSuccessRate: Math.round(successRate * 100) / 100,
    avgLatencyMs: Math.max(0, Math.round(requests.p50Ms)),
    requestsObserved: requests.total,
  };
}

