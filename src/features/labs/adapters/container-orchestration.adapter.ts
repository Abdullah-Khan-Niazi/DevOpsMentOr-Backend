import { z } from 'zod';
import { env } from '../../../app/config';
import { AppError, ERROR_CODES } from '../../../shared/errors';
import { HTTP_STATUS } from '../../../shared/constants';
import { logger } from '../../../shared/logger';

/**
 * Adapter for the Labs engine API v2 (contract §5).
 *
 * Every call: base URL only from `CONTAINER_ORCHESTRATION_API_URL`, `redirect:
 * 'error'`, bearer `CONTAINER_ORCHESTRATION_API_KEY`, `AbortSignal.timeout`,
 * responses validated with zod. Failures map to 503 `LAB_ENV_UNREACHABLE`.
 * Command text, command output and credentials are never logged; logs carry
 * only `{ code, status, instanceId }`.
 */

export interface LabServiceEndpoint {
  port: number;
  label: string;
  url: string;
}

export interface ContainerExposedPort {
  port: number;
  label: string;
}

/** Body of `POST /instances` (contract §5): the image comes from `lab_images`, the sizes from image defaults and lab overrides. */
export interface ContainerInstanceInput {
  instanceId: number;
  /** `lab_images.reference`. */
  image: string;
  cpuCores: number;
  ramMb: number;
  shellUser: 'student' | 'root';
  exposedPorts: ContainerExposedPort[];
  requiresSysbox: boolean;
  ttlSeconds: number;
}

export interface ContainerInstanceEndpoint {
  terminalUrl: string;
  services: LabServiceEndpoint[];
  expiresAt: string | null;
}

export interface ContainerInstanceLookup {
  terminalUrl: string | null;
  services: LabServiceEndpoint[];
  status: string | null;
}

/** One toolchain image of `GET /images`. */
export interface LabEngineImage {
  name: string;
  reference: string;
  toolchain: string;
  shellUser: 'student' | 'root';
  exposedPorts: ContainerExposedPort[];
  requiresSysbox: boolean;
  description: string;
  sizeBytes: number;
}

export interface ContainerCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface ContainerHttpProbeResult {
  statusCode: number;
}

/* ── Response schemas ───────────────────────────────────────────────────── */

const serviceEndpointSchema = z.object({
  port: z.number().int().min(1).max(65535),
  label: z.string(),
  url: z.string(),
});

const instanceLookupSchema = z.object({
  terminalUrl: z.string().nullable().optional().transform((value) => value ?? null),
  services: z.array(serviceEndpointSchema).optional().transform((value) => value ?? []),
  status: z.string().nullable().optional().transform((value) => value ?? null),
});

const createInstanceSchema = z.object({
  terminalUrl: z.string().min(1),
  services: z.array(serviceEndpointSchema).default([]),
  expiresAt: z.string().nullable().optional().transform((value) => value ?? null),
});

const engineImageSchema = z.object({
  name: z.string().min(1),
  reference: z.string().min(1),
  toolchain: z.string().min(1),
  shellUser: z.enum(['student', 'root']),
  exposedPorts: z.array(z.object({ port: z.number().int().min(1).max(65535), label: z.string() })).default([]),
  requiresSysbox: z.boolean().default(false),
  description: z.string().nullable().optional().transform((value) => value ?? ''),
  sizeBytes: z.number().min(0).default(0),
});

/** `GET /images`: a bare array or the usual `{ success, data }` envelope. */
const imagesResponseSchema = z.union([
  z.array(engineImageSchema),
  z.object({ data: z.array(engineImageSchema) }).transform((body) => body.data),
]);

/**
 * Exec response. `exitCode` is required and never defaults to 0: a response
 * without it is a failed call. The optional fields keep this compatible with
 * the Labs exec before and after the orchestrator changes (contracts §6.3).
 */
const execResponseSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string().default(''),
  timedOut: z.boolean().default(false),
  durationMs: z.number().default(0),
  truncated: z.object({ stdout: z.boolean(), stderr: z.boolean() }).partial().default({}),
});

const httpProbeSchema = z.object({
  statusCode: z.number().int().min(0).max(999),
});

/* ── Timeouts and limits ────────────────────────────────────────────────── */

const HEALTH_TIMEOUT_MS = 3_000;
const INSTANCE_LOOKUP_TIMEOUT_MS = 5_000;
const INSTANCE_CONTROL_TIMEOUT_MS = 15_000;
// Must exceed the engine readiness window (30 s) plus container create + sysbox start; slow images (Jenkins, Prometheus/Grafana) need ~40-60 s.
const INSTANCE_CREATE_TIMEOUT_MS = 75_000;
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;
const TIMEOUT_GRACE_MS = 5_000;
const IMAGES_TIMEOUT_MS = 10_000;
/** Exit code reported for a command that exceeded its timeout (never a pass). */
const TIMED_OUT_EXIT_CODE = 124;

type FailureCode = typeof ERROR_CODES.LAB_ENV_UNREACHABLE;
type LogContext = Record<string, string | number>;

interface RequestOptions {
  method: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  timeoutMs: number;
  failure: FailureCode;
  log: LogContext;
  /** Return abort errors to the caller instead of mapping them to a 503 (exec timeouts). */
  rethrowAbort?: boolean;
}

function unavailable(code: FailureCode): AppError {
  return new AppError('The lab environment is unreachable. Please try again.', HTTP_STATUS.SERVICE_UNAVAILABLE, [
    { code },
  ]);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** Instance ids are interpolated into paths, so only positive safe integers pass. */
function instancePath(instanceId: number, suffix = ''): string {
  if (!Number.isSafeInteger(instanceId) || instanceId <= 0) {
    throw new Error('Invalid lab instance id.');
  }
  return `/instances/${instanceId}${suffix}`;
}

/**
 * F6 §08 abstract adapter for the external container orchestration API
 * (Docker / Kubernetes pod provisioning and teardown).
 *
 * BLOCKING condition (F6 §12): the target API URL MUST come from
 * `CONTAINER_ORCHESTRATION_API_URL` in `.env`. When it is empty the adapter
 * fails with a user-safe 500 (invariant 13) and a Pino error log; no
 * credentials or command output are ever logged.
 */
export class ContainerOrchestrationAdapter {
  /**
   * Bearer key for the orchestration API. Present only when
   * `CONTAINER_ORCHESTRATION_API_KEY` is configured; the value is never logged.
   */
  private authHeaders(): Record<string, string> {
    return env.CONTAINER_ORCHESTRATION_API_KEY
      ? { Authorization: `Bearer ${env.CONTAINER_ORCHESTRATION_API_KEY}` }
      : {};
  }

  /** Lightweight reachability check against the Labs orchestrator `/health` endpoint. */
  async checkHealth(): Promise<{ available: boolean; reason?: string }> {
    if (!env.CONTAINER_ORCHESTRATION_API_URL) {
      return { available: false, reason: 'Lab orchestration service is not configured.' };
    }
    const endpoint = env.CONTAINER_ORCHESTRATION_API_URL.replace(/\/$/, '');
    try {
      const response = await fetch(`${endpoint}/health`, {
        method: 'GET',
        headers: this.authHeaders(),
        redirect: 'error',
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (!response.ok) {
        return {
          available: false,
          reason: `Lab runtime responded with HTTP ${response.status}.`,
        };
      }
      return { available: true };
    } catch (error) {
      return {
        available: false,
        reason: isAbortError(error)
          ? 'Lab runtime health check timed out.'
          : 'Lab runtime service is offline or unreachable.',
      };
    }
  }

  /** Throws 503 LAB_ENV_UNREACHABLE unless the Labs runtime is up and responding. */
  async assertReachable(): Promise<void> {
    const health = await this.checkHealth();
    if (!health.available) {
      throw new AppError(
        'Lab runtime service is currently offline. Please try again later.',
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        [{ code: ERROR_CODES.LAB_ENV_UNREACHABLE }],
      );
    }
  }

  /** Instance lookup. Null only on 404; every other failure throws 503. */
  async getInstance(instanceId: number): Promise<ContainerInstanceLookup | null> {
    const log = { instanceId };
    const response = await this.fetchResponse(instancePath(instanceId), {
      method: 'GET',
      timeoutMs: INSTANCE_LOOKUP_TIMEOUT_MS,
      failure: ERROR_CODES.LAB_ENV_UNREACHABLE,
      log,
    });
    if (response.status === 404) {
      return null;
    }
    this.ensureOk(response, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
    return this.parseJson(response, instanceLookupSchema, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
  }

  async createInstance(input: ContainerInstanceInput): Promise<ContainerInstanceEndpoint> {
    // Explicit fields only: the container never receives or stores a root credential.
    const log = { instanceId: input.instanceId };
    const response = await this.fetchResponse('/instances', {
      method: 'POST',
      body: {
        instanceId: input.instanceId,
        image: input.image,
        cpuCores: input.cpuCores,
        ramMb: input.ramMb,
        shellUser: input.shellUser,
        exposedPorts: input.exposedPorts,
        requiresSysbox: input.requiresSysbox,
        ttlSeconds: input.ttlSeconds,
      },
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
      failure: ERROR_CODES.LAB_ENV_UNREACHABLE,
      log,
    });
    this.ensureOk(response, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
    return this.parseJson(response, createInstanceSchema, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
  }

  /** Toolchain images the engine can run (`GET /images`). */
  async listImages(): Promise<LabEngineImage[]> {
    const response = await this.fetchResponse('/images', {
      method: 'GET',
      timeoutMs: IMAGES_TIMEOUT_MS,
      failure: ERROR_CODES.LAB_ENV_UNREACHABLE,
      log: {},
    });
    this.ensureOk(response, ERROR_CODES.LAB_ENV_UNREACHABLE, {});
    return this.parseJson(response, imagesResponseSchema, ERROR_CODES.LAB_ENV_UNREACHABLE, {});
  }

  async stopInstance(instanceId: number): Promise<void> {
    const log = { instanceId };
    const response = await this.fetchResponse(instancePath(instanceId, '/stop'), {
      method: 'POST',
      timeoutMs: INSTANCE_CONTROL_TIMEOUT_MS,
      failure: ERROR_CODES.LAB_ENV_UNREACHABLE,
      log,
    });
    this.ensureOk(response, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
  }

  /** Idempotent: a 404 (already gone) counts as terminated. */
  async terminateInstance(instanceId: number): Promise<void> {
    const log = { instanceId };
    const response = await this.fetchResponse(instancePath(instanceId), {
      method: 'DELETE',
      timeoutMs: INSTANCE_CONTROL_TIMEOUT_MS,
      failure: ERROR_CODES.LAB_ENV_UNREACHABLE,
      log,
    });
    if (response.status === 404) {
      return;
    }
    this.ensureOk(response, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
  }

  /**
   * Runs one shell command in the learner's environment. A command that
   * exceeds `timeoutMs` (plus a grace period) resolves to `{ timedOut: true,
   * exitCode: 124 }`, which callers must treat as a failed check.
   */
  async executeCommand(
    instanceId: number,
    command: string,
    opts?: { timeoutMs?: number },
  ): Promise<ContainerCommandResult> {
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const log = { instanceId };
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await this.fetchResponse(instancePath(instanceId, '/exec'), {
        method: 'POST',
        body: { command, timeoutMs },
        timeoutMs: timeoutMs + TIMEOUT_GRACE_MS,
        failure: ERROR_CODES.LAB_ENV_UNREACHABLE,
        log,
        rethrowAbort: true,
      });
    } catch (error) {
      if (isAbortError(error)) {
        logger.warn({ instanceId }, 'Lab command exceeded its timeout');
        return {
          exitCode: TIMED_OUT_EXIT_CODE,
          stdout: '',
          stderr: '',
          timedOut: true,
          durationMs: Date.now() - startedAt,
        };
      }
      throw error;
    }
    this.ensureOk(response, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
    const body = await this.parseJson(response, execResponseSchema, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
    return {
      exitCode: body.exitCode,
      stdout: body.stdout,
      stderr: body.stderr,
      timedOut: body.timedOut,
      durationMs: body.durationMs,
    };
  }

  /** Server-side HTTP probe against the lab environment; `statusCode` is the only output used. */
  async probeHttp(
    instanceId: number,
    opts: { path: string; port: number; timeoutMs: number },
  ): Promise<ContainerHttpProbeResult> {
    const log = { instanceId };
    const response = await this.fetchResponse(instancePath(instanceId, '/http'), {
      method: 'POST',
      body: { path: opts.path, port: opts.port, timeoutMs: opts.timeoutMs },
      timeoutMs: opts.timeoutMs + TIMEOUT_GRACE_MS,
      failure: ERROR_CODES.LAB_ENV_UNREACHABLE,
      log,
    });
    this.ensureOk(response, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
    return this.parseJson(response, httpProbeSchema, ERROR_CODES.LAB_ENV_UNREACHABLE, log);
  }

  /**
   * Single outbound call. Network errors, redirects and aborts map to the
   * request's failure code (abort rethrown when `rethrowAbort`). Status is
   * left to the caller so lookups can treat 404 as "not found".
   */
  private async fetchResponse(path: string, options: RequestOptions): Promise<Response> {
    const endpoint = this.endpointOrThrow();
    try {
      return await fetch(`${endpoint}${path}`, {
        method: options.method,
        headers: {
          ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...this.authHeaders(),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      if (options.rethrowAbort && isAbortError(error)) {
        throw error;
      }
      logger.error(
        { code: options.failure, reason: isAbortError(error) ? 'timeout' : 'network', ...options.log },
        'Lab orchestration request failed',
      );
      throw unavailable(options.failure);
    }
  }

  private ensureOk(response: Response, failure: FailureCode, log: LogContext): void {
    if (!response.ok) {
      logger.error({ code: failure, status: response.status, ...log }, 'Lab orchestration request rejected');
      throw unavailable(failure);
    }
  }

  private async parseJson<S extends z.ZodTypeAny>(
    response: Response,
    schema: S,
    failure: FailureCode,
    log: LogContext,
  ): Promise<z.output<S>> {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      logger.error({ code: failure, status: response.status, ...log }, 'Lab orchestration returned invalid JSON');
      throw unavailable(failure);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      logger.error(
        {
          code: failure,
          status: response.status,
          ...log,
          fields: parsed.error.issues.map((issue) => issue.path.join('.')),
        },
        'Lab orchestration response failed validation',
      );
      throw unavailable(failure);
    }
    return parsed.data as z.output<S>;
  }

  private endpointOrThrow(): string {
    if (!env.CONTAINER_ORCHESTRATION_API_URL) {
      logger.error('Container orchestration API URL is not configured.');
      throw new AppError(
        'The lab environment is not available right now. Please try again later.',
        HTTP_STATUS.INTERNAL_SERVER_ERROR,
      );
    }
    return env.CONTAINER_ORCHESTRATION_API_URL.replace(/\/$/, '');
  }
}

export const containerOrchestrationAdapter = new ContainerOrchestrationAdapter();
