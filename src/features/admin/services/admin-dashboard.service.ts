import { cacheKeys, redisClient } from '../../../app/cache/redis';
import type { AdminDashboardDto } from '../dto/admin.dto';
import type { IAdminDashboardRepository } from '../repositories/admin-dashboard.repository';
import { adminDashboardRepository } from '../repositories/admin-dashboard.repository';
import { observabilityService } from '../../analytics/services/observability.service';
import { logger } from '../../../shared/logger';
import { applyMeasuredRequestHealth } from '../repositories/admin-dashboard.metrics';
import type { RequestMetricsDto } from '../../analytics/dto/observability.dto';

const KPI_CACHE_TTL_SECONDS = 5 * 60;

export interface RequestSummarySource {
  getObservability(range: '24h'): Promise<{ requests: RequestMetricsDto }>;
}

/**
 * ADM-06: platform KPI dashboard. Aggregates are live database queries
 * (F2 §06) cached in Redis for 5 minutes. `labsCompleted` remains a forward
 * hook from F6 until lab execution ships.
 */
export class AdminDashboardService {
  constructor(
    private readonly dashboard: IAdminDashboardRepository = adminDashboardRepository,
    private readonly observability: RequestSummarySource = observabilityService,
  ) {}

  async getKPIs(): Promise<AdminDashboardDto> {
    const cacheKey = cacheKeys.adminDashboard();
    const cached = await redisClient.get(cacheKey);
    if (cached) {
      return JSON.parse(cached) as AdminDashboardDto;
    }

    const [kpis, recentAuditLogs, requests] = await Promise.all([
      this.dashboard.getKpis(),
      this.dashboard.getRecentAuditLogs(10),
      this.observability
        .getObservability('24h')
        .then((obs) => obs.requests)
        .catch((err: unknown) => {
          logger.warn({ err }, 'Dashboard request health unavailable');
          return null;
        }),
    ]);

    const payload: AdminDashboardDto = {
      kpis: kpis.telemetry ? { ...kpis, telemetry: applyMeasuredRequestHealth(kpis.telemetry, requests) } : kpis,
      recentAuditLogs,
    };
    await redisClient.set(cacheKey, JSON.stringify(payload), 'EX', KPI_CACHE_TTL_SECONDS);

    return payload;
  }
}

export const adminDashboardService = new AdminDashboardService();