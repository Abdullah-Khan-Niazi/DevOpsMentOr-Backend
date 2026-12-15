import { env } from '../../../app/config';
import { HTTP_STATUS } from '../../../shared/constants';
import { NotFoundError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { jobRunRecorder, OBS_JOB_NAMES } from '../../../shared/observability';
import { activityLogService } from '../../progress/services/ActivityLogService';
import type { LabsRepository } from '../repositories/labs.repository';
import { labsRepository } from '../repositories/labs.repository';
import type { ContainerOrchestrationAdapter } from '../adapters/container-orchestration.adapter';
import { containerOrchestrationAdapter } from '../adapters/container-orchestration.adapter';
import type { VpnService } from '../services/VpnService';
import { vpnService } from '../services/VpnService';

/**
 * Longest a provision may stay `pending`: container create (75 s) + setup (180 s) + verification
 * and slack. Older pending rows belong to a provision that died (backend restart, crash).
 */
export const PENDING_PROVISION_BUDGET_MS = 6 * 60 * 1000;

export interface LabTtlMonitorJobDeps {
  repo: Pick<LabsRepository, 'listExpiredInstances' | 'listPendingInstances' | 'updateInstanceStatus'>;
  orchestration: Pick<ContainerOrchestrationAdapter, 'terminateInstance'>;
  vpn: Pick<VpnService, 'releaseAssignmentForUser'>;
  intervalSeconds: number;
}

function defaultDeps(): LabTtlMonitorJobDeps {
  return {
    repo: labsRepository,
    orchestration: containerOrchestrationAdapter,
    vpn: vpnService,
    intervalSeconds: env.LAB_TTL_MONITOR_INTERVAL_SECONDS,
  };
}

/**
 * F6 §05 §08 TTL enforcement (AC-04/AC-11): every `intervalSeconds` the job
 * finds instances past their `expires_at`, terminates them at the
 * orchestration layer, marks them `terminated`, releases the learner's VPN
 * assignment (decrementing `vpn_servers.current_users`) and writes the
 * LAB_TERMINATED activity event. Failures are logged; the monitor never
 * crashes the process.
 */
export class LabTtlMonitorJob {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: LabTtlMonitorJobDeps = defaultDeps()) {}

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.run().catch((error) => {
        logger.error({ err: error }, 'Lab TTL monitor run failed');
      });
    }, this.deps.intervalSeconds * 1000);
    this.timer.unref();
    // A fresh process has no provision in flight: anything still pending is orphaned by the restart.
    void this.reconcilePending({ all: true }).catch((error) => {
      logger.error({ err: error }, 'Lab pending-instance reconcile at startup failed');
    });
    jobRunRecorder.schedule(OBS_JOB_NAMES.LAB_TTL_MONITOR, this.deps.intervalSeconds * 1000);
    logger.info(`Lab TTL monitor started (interval: ${this.deps.intervalSeconds}s)`);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One sweep (recorded for the observability dashboard); exposed for tests. */
  run(): Promise<number> {
    return jobRunRecorder.track(OBS_JOB_NAMES.LAB_TTL_MONITOR, this.deps.intervalSeconds * 1000, () =>
      this.sweep(),
    );
  }

  /**
   * Fails instances stuck in `pending`: the provisioning process that owned them is gone, so the
   * container (if any) is torn down through the engine, the row becomes `error` and the learner's
   * VPN slot is released. `all` (startup) ignores age; the periodic sweep only takes rows older than
   * the provisioning budget. A teardown that cannot reach the engine leaves the row for the next tick.
   */
  async reconcilePending(options: { all: boolean }): Promise<number> {
    const cutoff = options.all ? undefined : new Date(Date.now() - PENDING_PROVISION_BUDGET_MS);
    const stuck = await this.deps.repo.listPendingInstances(cutoff);
    let failed = 0;
    for (const instance of stuck) {
      try {
        await this.deps.orchestration.terminateInstance(instance.instanceId);
      } catch (error) {
        const status = (error as { statusCode?: number })?.statusCode;
        if (!(error instanceof NotFoundError) && status !== HTTP_STATUS.NOT_FOUND) {
          logger.error({ err: error, instanceId: instance.instanceId }, 'Pending-instance teardown failed');
          continue;
        }
      }
      await this.deps.repo.updateInstanceStatus(instance.instanceId, 'error');
      await this.deps.vpn.releaseAssignmentForUser(instance.userId);
      logger.warn(
        { instanceId: instance.instanceId, userId: instance.userId, startup: options.all },
        'Lab instance was still pending after its provisioning process ended; marked error',
      );
      failed += 1;
    }
    return failed;
  }

  private async sweep(): Promise<number> {
    // Pending rows past the provisioning budget are reconciled on every tick as well.
    await this.reconcilePending({ all: false }).catch((error) => {
      logger.error({ err: error }, 'Lab pending-instance sweep failed');
    });
    const expired = await this.deps.repo.listExpiredInstances();
    let terminated = 0;
    for (const instance of expired) {
      try {
        await this.deps.orchestration.terminateInstance(instance.instanceId);
      } catch (error) {
        const status = (error as { statusCode?: number })?.statusCode;
        if (!(error instanceof NotFoundError) && status !== HTTP_STATUS.NOT_FOUND) {
          logger.error({ err: error, instanceId: instance.instanceId }, 'TTL terminate failed');
          continue;
        }
      }
      await this.deps.repo.updateInstanceStatus(instance.instanceId, 'terminated');
      await this.deps.vpn.releaseAssignmentForUser(instance.userId);
      await activityLogService.recordEvent(instance.userId, 'LAB_TERMINATED', {
        labId: instance.labId,
        labType: instance.labType,
        instanceId: instance.instanceId,
        reason: 'ttl_expired',
      });
      terminated += 1;
    }
    if (terminated > 0) {
      logger.info({ terminated }, 'Lab TTL monitor terminated expired instances');
    }
    return terminated;
  }
}

export const labTtlMonitorJob = new LabTtlMonitorJob();