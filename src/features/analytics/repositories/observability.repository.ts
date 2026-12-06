import type Redis from 'ioredis';
import { redisClient } from '../../../app/cache/redis';
import { OBS_BUCKET_TTL_SECONDS, obsKeys } from '../../../shared/observability';
import type { RedisHash } from '../services/observability.aggregation';

type PipelineResult = Array<[Error | null, unknown]> | null;

/** Raw per-bucket reads; index i of every array corresponds to `periods[i]`. */
export interface RequestBucketsRaw {
  totals: RedisHash[];
  routes: RedisHash[];
}

export interface DbBucketsRaw {
  totals: RedisHash[];
  queries: RedisHash[];
  maxes: Array<Record<string, number>>;
  fingerprintTexts: RedisHash;
  slowList: string[];
}

export interface JobsRaw {
  states: RedisHash[];
  counts: RedisHash[];
  failures: string[];
}

export interface PageViewBucketsRaw {
  totals: number[];
  paths: RedisHash[];
  visitors: number[];
  uniqueVisitors: number;
}

/** One normalized page-view increment for a period (hour or day id). */
export interface PageViewWrite {
  period: string;
  path: string;
  pathId: string;
  views: number;
  visitors: string[];
}

function value<T>(results: PipelineResult, index: number, fallback: T): T {
  const entry = results?.[index];
  if (!entry || entry[0]) return fallback;
  return (entry[1] as T) ?? fallback;
}

function zsetToRecord(flat: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!Array.isArray(flat)) return out;
  for (let i = 0; i + 1 < flat.length; i += 2) {
    out[String(flat[i])] = Number(flat[i + 1]) || 0;
  }
  return out;
}

/**
 * Redis access for the observability dashboard. Every key is computed from
 * the requested bucket ids (no KEYS/SCAN); reads are batched in pipelines.
 */
export class ObservabilityRepository {
  constructor(private readonly redis: () => Redis = () => redisClient) {}

  private async exec(build: (p: ReturnType<Redis['pipeline']>) => void): Promise<PipelineResult> {
    const pipeline = this.redis().pipeline();
    build(pipeline);
    return pipeline.exec();
  }

  async readRequestBuckets(periods: string[]): Promise<RequestBucketsRaw> {
    const results = await this.exec((p) => {
      for (const period of periods) {
        p.hgetall(obsKeys.requestTotals(period));
        p.hgetall(obsKeys.requestRoutes(period));
      }
    });
    return {
      totals: periods.map((_, i) => value<RedisHash>(results, i * 2, {})),
      routes: periods.map((_, i) => value<RedisHash>(results, i * 2 + 1, {})),
    };
  }

  async readDbBuckets(periods: string[], slowListMax: number): Promise<DbBucketsRaw> {
    const results = await this.exec((p) => {
      for (const period of periods) {
        p.hgetall(obsKeys.dbTotals(period));
        p.hgetall(obsKeys.dbQueries(period));
        p.zrange(obsKeys.dbQueryMax(period), '0', '-1', 'WITHSCORES');
      }
      p.hgetall(obsKeys.dbFingerprints());
      p.lrange(obsKeys.dbSlowList(), 0, slowListMax - 1);
    });
    const base = periods.length * 3;
    return {
      totals: periods.map((_, i) => value<RedisHash>(results, i * 3, {})),
      queries: periods.map((_, i) => value<RedisHash>(results, i * 3 + 1, {})),
      maxes: periods.map((_, i) => zsetToRecord(value<unknown>(results, i * 3 + 2, []))),
      fingerprintTexts: value<RedisHash>(results, base, {}),
      slowList: value<string[]>(results, base + 1, []),
    };
  }

  async readJobs(names: string[], periods: string[], failuresMax: number): Promise<JobsRaw> {
    const results = await this.exec((p) => {
      for (const name of names) p.hgetall(obsKeys.jobState(name));
      for (const period of periods) p.hgetall(obsKeys.jobCounts(period));
      p.lrange(obsKeys.jobFailures(), 0, failuresMax - 1);
    });
    return {
      states: names.map((_, i) => value<RedisHash>(results, i, {})),
      counts: periods.map((_, i) => value<RedisHash>(results, names.length + i, {})),
      failures: value<string[]>(results, names.length + periods.length, []),
    };
  }

  /** Which process instance ids still have a live heartbeat key. */
  async instancesAlive(instanceIds: string[]): Promise<boolean[]> {
    if (instanceIds.length === 0) return [];
    const results = await this.exec((p) => {
      for (const id of instanceIds) p.exists(obsKeys.instanceAlive(id));
    });
    return instanceIds.map((_, i) => Number(value<number>(results, i, 0)) === 1);
  }

  async readPageViewBuckets(periods: string[]): Promise<PageViewBucketsRaw> {
    const results = await this.exec((p) => {
      for (const period of periods) {
        p.get(obsKeys.pageViewTotal(period));
        p.hgetall(obsKeys.pageViewPaths(period));
        p.pfcount(obsKeys.pageViewVisitors(period));
      }
      p.pfcount(...periods.map((period) => obsKeys.pageViewVisitors(period)));
    });
    return {
      totals: periods.map((_, i) => Number(value<string | null>(results, i * 3, '0')) || 0),
      paths: periods.map((_, i) => value<RedisHash>(results, i * 3 + 1, {})),
      visitors: periods.map((_, i) => Number(value<number>(results, i * 3 + 2, 0)) || 0),
      uniqueVisitors: Number(value<number>(results, periods.length * 3, 0)) || 0,
    };
  }

  /** Union visitor count per path over the given periods. */
  async countPathVisitors(periods: string[], pathIds: string[]): Promise<number[]> {
    if (pathIds.length === 0) return [];
    const results = await this.exec((p) => {
      for (const pathId of pathIds) {
        p.pfcount(...periods.map((period) => obsKeys.pageViewPathVisitors(period, pathId)));
      }
    });
    return pathIds.map((_, i) => Number(value<number>(results, i, 0)) || 0);
  }

  /**
   * Which of `paths` may be stored as their own field per paths-hash: a path
   * already present is always allowed; new paths are allowed while the hash
   * holds fewer than `maxPaths` fields.
   */
  async admitPaths(
    entries: Array<{ period: string; path: string }>,
    maxPaths: number,
  ): Promise<boolean[]> {
    if (entries.length === 0) return [];
    const periods = [...new Set(entries.map((e) => e.period))];
    const results = await this.exec((p) => {
      for (const period of periods) p.hlen(obsKeys.pageViewPaths(period));
      for (const e of entries) p.hexists(obsKeys.pageViewPaths(e.period), e.path);
    });
    const sizes = new Map(periods.map((period, i) => [period, Number(value<number>(results, i, 0)) || 0]));
    return entries.map((e, i) => {
      if (Number(value<number>(results, periods.length + i, 0)) === 1) return true;
      const size = sizes.get(e.period) ?? 0;
      if (size < maxPaths) {
        sizes.set(e.period, size + 1);
        return true;
      }
      return false;
    });
  }

  async writePageViews(writes: PageViewWrite[]): Promise<void> {
    if (writes.length === 0) return;
    const results = await this.exec((p) => {
      const touched = new Set<string>();
      for (const w of writes) {
        const totalKey = obsKeys.pageViewTotal(w.period);
        const pathsKey = obsKeys.pageViewPaths(w.period);
        p.incrby(totalKey, w.views);
        p.hincrby(pathsKey, w.path, w.views);
        touched.add(totalKey).add(pathsKey);
        if (w.visitors.length > 0) {
          const uvKey = obsKeys.pageViewVisitors(w.period);
          const pathUvKey = obsKeys.pageViewPathVisitors(w.period, w.pathId);
          p.pfadd(uvKey, ...w.visitors);
          p.pfadd(pathUvKey, ...w.visitors);
          touched.add(uvKey).add(pathUvKey);
        }
      }
      for (const key of touched) p.expire(key, OBS_BUCKET_TTL_SECONDS);
    });
    const failed = results?.find(([err]) => err);
    if (failed) throw failed[0];
  }

  async getCachedJson<T>(key: string): Promise<T | null> {
    const raw = await this.redis().get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async setCachedJson(key: string, data: unknown, ttlSeconds: number): Promise<void> {
    await this.redis().set(key, JSON.stringify(data), 'EX', ttlSeconds);
  }
}

export const observabilityRepository = new ObservabilityRepository();
