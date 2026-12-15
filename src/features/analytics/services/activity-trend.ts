import type { ActivityTrendDto } from '../dto/analytics.dto';

/**
 * One point per UTC day for the last `days` days ending today: days with no activity
 * are explicit zeros (a chart otherwise draws a straight line across the gap and the
 * x axis skips dates), and aggregate columns that MySQL returns as strings are numbers.
 */
export function fillActivityTrend(
  rows: ReadonlyArray<{
    date: string;
    activeUsers: number | string;
    newSignups: number | string;
    courseCompletions: number | string;
    pointsAwarded: number | string;
  }>,
  days: number,
  now: number = Date.now(),
): ActivityTrendDto['data'] {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const byDay = new Map(rows.map((row) => [row.date.slice(0, 10), row]));
  const span = Math.max(1, Math.floor(days));
  const out: ActivityTrendDto['data'] = [];
  for (let i = span - 1; i >= 0; i--) {
    const key = new Date(today - i * DAY_MS).toISOString().slice(0, 10);
    const row = byDay.get(key);
    out.push({
      date: `${key}T00:00:00.000Z`,
      activeUsers: Number(row?.activeUsers ?? 0),
      newSignups: Number(row?.newSignups ?? 0),
      courseCompletions: Number(row?.courseCompletions ?? 0),
      pointsAwarded: Number(row?.pointsAwarded ?? 0),
    });
  }
  return out;
}
