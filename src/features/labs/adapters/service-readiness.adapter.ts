import { z } from 'zod';
import { env } from '../../../app/config';
import { AppError, ERROR_CODES, NotFoundError } from '../../../shared/errors';
import { HTTP_STATUS } from '../../../shared/constants';
import { logger } from '../../../shared/logger';

/**
 * Engine call for `GET /instances/:id/ports/:port/ready` (Labs engine): a TCP connect to the
 * container port. Kept apart from the main orchestration adapter. Same rules: base URL only from
 * `CONTAINER_ORCHESTRATION_API_URL`, bearer key, `redirect: 'error'`, timeout, zod-validated body.
 */

const READY_TIMEOUT_MS = 6_000;

const readySchema = z.object({ ready: z.boolean() });

function unavailable(): AppError {
  return new AppError('The lab environment is unreachable. Please try again.', HTTP_STATUS.SERVICE_UNAVAILABLE, [
    { code: ERROR_CODES.LAB_ENV_UNREACHABLE },
  ]);
}

export class ServiceReadinessAdapter {
  /** True when the port accepts connections. 404 from the engine (no container / undeclared port) is a NotFoundError. */
  async isPortReady(instanceId: number, port: number): Promise<boolean> {
    if (!Number.isSafeInteger(instanceId) || instanceId <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid instance id or port.');
    }
    if (!env.CONTAINER_ORCHESTRATION_API_URL) {
      throw unavailable();
    }
    const endpoint = env.CONTAINER_ORCHESTRATION_API_URL.replace(/\/$/, '');
    let response: Response;
    try {
      response = await fetch(`${endpoint}/instances/${instanceId}/ports/${port}/ready`, {
        method: 'GET',
        headers: env.CONTAINER_ORCHESTRATION_API_KEY
          ? { Authorization: `Bearer ${env.CONTAINER_ORCHESTRATION_API_KEY}` }
          : {},
        redirect: 'error',
        signal: AbortSignal.timeout(READY_TIMEOUT_MS),
      });
    } catch {
      logger.warn({ code: ERROR_CODES.LAB_ENV_UNREACHABLE, instanceId }, 'Lab port readiness request failed');
      throw unavailable();
    }
    if (response.status === 404) {
      throw new NotFoundError('That service is not available in this lab environment.', [
        { code: ERROR_CODES.INSTANCE_NOT_FOUND },
      ]);
    }
    if (!response.ok) {
      logger.warn({ code: ERROR_CODES.LAB_ENV_UNREACHABLE, status: response.status, instanceId }, 'Lab port readiness rejected');
      throw unavailable();
    }
    const parsed = readySchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw unavailable();
    return parsed.data.ready;
  }
}

export const serviceReadinessAdapter = new ServiceReadinessAdapter();
