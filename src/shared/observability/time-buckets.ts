/** UTC hour/day bucket helpers shared by the recorders and the dashboard reader. */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

export type BucketGranularity = 'hour' | 'day';

export interface TimeBucket {
  /** Redis period id: `YYYYMMDDHH` (hour) or `YYYYMMDD` (day). */
  id: string;
  /** Bucket start, epoch ms (UTC). */
  start: number;
  /** ISO string of the bucket start. */
  iso: string;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** `YYYYMMDDHH` for the UTC hour containing `ms`. */
export function hourId(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}`;
}

/** `YYYYMMDD` for the UTC day containing `ms`. */
export function dayId(ms: number): string {
  return hourId(ms).slice(0, 8);
}

export function floorHour(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

export function floorDay(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/**
 * The contiguous buckets (oldest first) ending with the bucket that
 * contains `now`: `count` hours or `count` days.
 */
export function buildBuckets(granularity: BucketGranularity, count: number, now: number): TimeBucket[] {
  const step = granularity === 'hour' ? HOUR_MS : DAY_MS;
  const last = granularity === 'hour' ? floorHour(now) : floorDay(now);
  const buckets: TimeBucket[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const start = last - i * step;
    buckets.push({
      id: granularity === 'hour' ? hourId(start) : dayId(start),
      start,
      iso: new Date(start).toISOString(),
    });
  }
  return buckets;
}
