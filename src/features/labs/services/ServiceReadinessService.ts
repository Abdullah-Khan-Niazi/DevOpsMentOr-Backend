import { ConflictError, ERROR_CODES, NotFoundError } from '../../../shared/errors';
import { serviceReadinessAdapter, type ServiceReadinessAdapter } from '../adapters/service-readiness.adapter';
import { labsRepository, type LabsRepository } from '../repositories/labs.repository';

export interface ServiceReadinessDeps {
  repo: Pick<LabsRepository, 'findInstanceForUser'>;
  readiness: Pick<ServiceReadinessAdapter, 'isPortReady'>;
}

/**
 * Learner-facing "is this lab web service listening yet?" check. The image's exposed ports are only
 * potential services, so the workspace asks before it embeds one (a proxy 502 is not an answer).
 */
export class ServiceReadinessService {
  constructor(
    private readonly deps: ServiceReadinessDeps = { repo: labsRepository, readiness: serviceReadinessAdapter },
  ) {}

  /** Ownership is checked like the other instance routes: another learner's instance is 404. */
  async isServiceReady(userId: number, instanceId: number, port: number): Promise<{ ready: boolean }> {
    const instance = await this.deps.repo.findInstanceForUser(userId, instanceId);
    if (!instance) {
      throw new NotFoundError('Lab instance not found.', [{ code: ERROR_CODES.INSTANCE_NOT_FOUND }]);
    }
    if (instance.status !== 'running') {
      throw new ConflictError('The lab instance is not running.', [{ code: ERROR_CODES.INSTANCE_NOT_RUNNING }]);
    }
    return { ready: await this.deps.readiness.isPortReady(instanceId, port) };
  }
}

export const serviceReadinessService = new ServiceReadinessService();
