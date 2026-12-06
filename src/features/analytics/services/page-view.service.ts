import {
  normalizePagePath,
  OBS_MAX_PATHS_PER_BUCKET,
  OBS_OTHER_PATH,
  shortHash,
} from '../../../shared/observability';
import { DAY_MS, dayId, hourId } from '../../../shared/observability/time-buckets';
import type { PageViewIngestResultDto } from '../dto/observability.dto';
import {
  observabilityRepository,
  type ObservabilityRepository,
  type PageViewWrite,
} from '../repositories/observability.repository';
import type { PageViewBatchInput } from '../validators/analytics.validator';

/** Client timestamps are honoured only inside this window around "now". */
const MAX_PAST_MS = DAY_MS;
const MAX_FUTURE_MS = 5 * 60_000;

export interface PageViewServiceDeps {
  repo: Pick<ObservabilityRepository, 'admitPaths' | 'writePageViews'>;
  now: () => number;
}

function defaultDeps(): PageViewServiceDeps {
  return { repo: observabilityRepository, now: Date.now };
}

/** Resolves a client-reported timestamp, clamped to [now - 24h, now]. */
export function resolveViewTime(at: string | undefined, now: number): number {
  if (!at) return now;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms) || ms < now - MAX_PAST_MS || ms > now + MAX_FUTURE_MS) return now;
  return Math.min(ms, now);
}

/**
 * Page-view beacon ingestion. Paths are re-normalized server-side (ids,
 * UUIDs, emails, tokens -> `:id`); the visitor id (`u:{userId}` for a
 * signed-in user, else `s:{sid}`) only ever enters HyperLogLog sketches.
 */
export class PageViewService {
  constructor(private readonly deps: PageViewServiceDeps = defaultDeps()) {}

  async ingest(input: PageViewBatchInput, userId: string | null): Promise<PageViewIngestResultDto> {
    const now = this.deps.now();
    const visitor = userId ? `u:${userId}` : input.sid ? `s:${input.sid}` : null;

    // Aggregate the batch per (period, path) before touching Redis.
    const grouped = new Map<string, { period: string; path: string; views: number }>();
    for (const view of input.views) {
      const path = normalizePagePath(view.path);
      const at = resolveViewTime(view.at, now);
      for (const period of [hourId(at), dayId(at)]) {
        const key = `${period}\u0000${path}`;
        const entry = grouped.get(key) ?? { period, path, views: 0 };
        entry.views += 1;
        grouped.set(key, entry);
      }
    }

    const entries = [...grouped.values()];
    const admitted = await this.deps.repo.admitPaths(entries, OBS_MAX_PATHS_PER_BUCKET);
    const writes = new Map<string, PageViewWrite>();
    entries.forEach((entry, i) => {
      const path = admitted[i] ? entry.path : OBS_OTHER_PATH;
      const key = `${entry.period}\u0000${path}`;
      const existing = writes.get(key);
      if (existing) {
        existing.views += entry.views;
      } else {
        writes.set(key, {
          period: entry.period,
          path,
          pathId: shortHash(path),
          views: entry.views,
          visitors: visitor ? [visitor] : [],
        });
      }
    });

    await this.deps.repo.writePageViews([...writes.values()]);
    return { accepted: input.views.length };
  }
}

export const pageViewService = new PageViewService();
