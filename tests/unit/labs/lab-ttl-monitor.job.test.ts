import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LabTtlMonitorJob,
  PENDING_PROVISION_BUDGET_MS,
  type LabTtlMonitorJobDeps,
} from '../../../src/features/labs/jobs/LabTtlMonitorJob';

type Mocked<T> = { [K in keyof T]: ReturnType<typeof vi.fn> };

vi.mock('../../../src/features/progress/services/ActivityLogService', () => ({
  activityLogService: {
    recordEvent: vi.fn(async () => undefined),
    getActivityHistory: vi.fn(async () => []),
  },
}));

function expiredInstance(overrides: Record<string, unknown> = {}) {
  return {
    instanceId: 42,
    userId: 7,
    vpnId: 1,
    labId: 1,
    labType: 'pro_lab' as const,
    hostname: null,
    assignedIp: null,
    sshPort: 22,
    rootPassword: 'secret',
    ramGb: 4,
    cpuCores: 4,
    diskGb: 30,
    status: 'running' as const,
    startedAt: new Date('2026-02-01T08:00:00Z'),
    expiresAt: new Date('2026-02-01T10:00:00Z'),
    terminatedAt: null,
    ...overrides,
  };
}

function makeJob(overrides: Partial<Record<keyof LabTtlMonitorJobDeps, unknown>> = {}) {
  const repo = (overrides.repo ?? {
    listExpiredInstances: vi.fn(async () => [expiredInstance()]),
    listPendingInstances: vi.fn(async () => []),
    updateInstanceStatus: vi.fn(async () => undefined),
  }) as Mocked<LabTtlMonitorJobDeps['repo']>;
  const orchestration = (overrides.orchestration ?? {
    terminateInstance: vi.fn(async () => undefined),
  }) as Mocked<LabTtlMonitorJobDeps['orchestration']>;
  const vpn = (overrides.vpn ?? {
    releaseAssignmentForUser: vi.fn(async () => undefined),
  }) as Mocked<LabTtlMonitorJobDeps['vpn']>;
  const job = new LabTtlMonitorJob({ repo, orchestration, vpn, intervalSeconds: 60 });
  return { job, repo, orchestration, vpn };
}

describe('LabTtlMonitorJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('terminates expired instances, marks them terminated and releases VPN slots', async () => {
    const { job, repo, orchestration, vpn } = makeJob();
    const terminated = await job.run();

    expect(terminated).toBe(1);
    expect(orchestration.terminateInstance).toHaveBeenCalledWith(42);
    expect(repo.updateInstanceStatus).toHaveBeenCalledWith(42, 'terminated');
    expect(vpn.releaseAssignmentForUser).toHaveBeenCalledWith(7);
    const recordEvent = vi.mocked(
      (await import('../../../src/features/progress/services/ActivityLogService')).activityLogService.recordEvent,
    );
    expect(recordEvent).toHaveBeenCalledWith(
      7,
      'LAB_TERMINATED',
      expect.objectContaining({ instanceId: 42, reason: 'ttl_expired' }),
    );
  });

  it('skips instances whose orchestration termination fails, without crashing', async () => {
    const orchestration = {
      terminateInstance: vi.fn(async () => {
        throw new Error('orchestration unreachable');
      }),
    };
    const { job, repo, vpn } = makeJob({ orchestration });
    const terminated = await job.run();
    expect(terminated).toBe(0);
    expect(repo.updateInstanceStatus).not.toHaveBeenCalled();
    expect(vpn.releaseAssignmentForUser).not.toHaveBeenCalled();
  });

  it('marks expired instance terminated and releases VPN when container is already gone (404)', async () => {
    const { NotFoundError } = await import('../../../src/shared/errors');
    const orchestration = {
      terminateInstance: vi.fn(async () => {
        throw new NotFoundError('Instance gone');
      }),
    };
    const { job, repo, vpn } = makeJob({ orchestration });
    const terminated = await job.run();
    expect(terminated).toBe(1);
    expect(repo.updateInstanceStatus).toHaveBeenCalledWith(42, 'terminated');
    expect(vpn.releaseAssignmentForUser).toHaveBeenCalledWith(7);
  });

  describe('pending instances (provisioning orphaned by a restart)', () => {
    function pendingRepo(rows: unknown[]) {
      return {
        listExpiredInstances: vi.fn(async () => []),
        listPendingInstances: vi.fn(async () => rows),
        updateInstanceStatus: vi.fn(async () => undefined),
      };
    }

    it('startup reconcile tears every pending row down through the engine, marks it error and frees the VPN slot', async () => {
      const repo = pendingRepo([expiredInstance({ instanceId: 7, userId: 3, status: 'pending' })]);
      const { job, orchestration, vpn } = makeJob({ repo });
      await expect(job.reconcilePending({ all: true })).resolves.toBe(1);
      expect(repo.listPendingInstances).toHaveBeenCalledWith(undefined);
      expect(orchestration.terminateInstance).toHaveBeenCalledWith(7);
      expect(repo.updateInstanceStatus).toHaveBeenCalledWith(7, 'error');
      expect(vpn.releaseAssignmentForUser).toHaveBeenCalledWith(3);
    });

    it('a pending row whose container never existed (404) is still failed, not left pending', async () => {
      const { NotFoundError } = await import('../../../src/shared/errors');
      const repo = pendingRepo([expiredInstance({ instanceId: 8, status: 'pending' })]);
      const orchestration = {
        terminateInstance: vi.fn(async () => {
          throw new NotFoundError('gone');
        }),
      };
      const { job } = makeJob({ repo, orchestration });
      await expect(job.reconcilePending({ all: true })).resolves.toBe(1);
      expect(repo.updateInstanceStatus).toHaveBeenCalledWith(8, 'error');
    });

    it('an unreachable engine leaves the row pending for the next tick', async () => {
      const repo = pendingRepo([expiredInstance({ instanceId: 9, status: 'pending' })]);
      const orchestration = {
        terminateInstance: vi.fn(async () => {
          throw new Error('engine unreachable');
        }),
      };
      const { job, vpn } = makeJob({ repo, orchestration });
      await expect(job.reconcilePending({ all: true })).resolves.toBe(0);
      expect(repo.updateInstanceStatus).not.toHaveBeenCalled();
      expect(vpn.releaseAssignmentForUser).not.toHaveBeenCalled();
    });

    it('the periodic sweep only takes pending rows older than the provisioning budget', async () => {
      const repo = pendingRepo([expiredInstance({ instanceId: 10, status: 'pending' })]);
      const { job } = makeJob({ repo });
      const before = Date.now();
      await job.run();
      const cutoff = repo.listPendingInstances.mock.calls[0][0] as Date;
      expect(cutoff).toBeInstanceOf(Date);
      expect(before - cutoff.getTime()).toBeGreaterThanOrEqual(PENDING_PROVISION_BUDGET_MS - 50);
      expect(repo.updateInstanceStatus).toHaveBeenCalledWith(10, 'error');
    });

    it('start() reconciles pending rows immediately, ignoring their age', async () => {
      const repo = pendingRepo([expiredInstance({ instanceId: 11, status: 'pending' })]);
      const { job } = makeJob({ repo });
      job.start();
      await vi.waitFor(() => expect(repo.updateInstanceStatus).toHaveBeenCalledWith(11, 'error'));
      expect(repo.listPendingInstances).toHaveBeenCalledWith(undefined);
      job.stop();
    });
  });
});
