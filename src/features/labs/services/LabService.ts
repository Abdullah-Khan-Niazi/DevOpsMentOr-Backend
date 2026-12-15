import { env } from '../../../app/config';
import { AppError, ConflictError, ERROR_CODES, ForbiddenError, NotFoundError } from '../../../shared/errors';
import { HTTP_STATUS } from '../../../shared/constants';
import { logger } from '../../../shared/logger';
import { redisClient, cacheKeys } from '../../../app/cache/redis';
import { activityLogService } from '../../progress/services/ActivityLogService';
import { awardService, type AwardService } from '../../gamification/services/award.service';
import type {
  ActiveInstanceDto,
  ExtendInstanceDto,
  LabDetailDto,
  LabDto,
  LabResourcesDto,
  LabServiceDto,
  ProvisionInstanceDto,
  StopInstanceDto,
  TerminateInstanceDto,
  VpnRegion,
} from '../dto/labs.dto';
import type { ContainerOrchestrationAdapter } from '../adapters/container-orchestration.adapter';
import { containerOrchestrationAdapter } from '../adapters/container-orchestration.adapter';
import type { EntitlementService } from './EntitlementService';
import { entitlementService } from './EntitlementService';
import type { VpnService } from './VpnService';
import { vpnService } from './VpnService';
import type { LabCheckService } from './LabCheckService';
import { labCheckService, labCompletionBonus, scalePoints } from './LabCheckService';
import type { InstanceRow, LabImageRow, LabsRepository, LabRow, SherlockRow } from '../repositories/labs.repository';
import { labsRepository } from '../repositories/labs.repository';
import { contentResourceService } from '../../content';
import { isLabReady, parseLabSpec } from '../validators/lab-spec.validator';
import type { LabSpec } from '../dto/lab-spec.dto';

export interface LabServiceDeps {
  repo: Pick<
    LabsRepository,
    | 'findLabById'
    | 'findLabBySlug'
    | 'listLabs'
    | 'findProLabByLabId'
    | 'findImageById'
    | 'findSherlockByLabId'
    | 'findActiveInstanceForUser'
    | 'findAnyActiveInstanceForUser'
    | 'findInstanceForUser'
    | 'insertInstance'
    | 'insertActivity'
    | 'updateInstanceStatus'
    | 'updateInstanceExpiry'
    | 'hasLabCompletionEvent'
    | 'getPointsMultiplier'
  >;
  orchestration: Pick<
    ContainerOrchestrationAdapter,
    'createInstance' | 'stopInstance' | 'terminateInstance' | 'getInstance'
  > &
    Partial<Pick<ContainerOrchestrationAdapter, 'checkHealth' | 'assertReachable'>>;
  entitlement: Pick<EntitlementService, 'assertLabAccess' | 'getLabTtlHours' | 'getExtensionLimit'>;
  vpn: Pick<VpnService, 'ensureAssignmentForProvision' | 'releaseAssignmentForUser'>;
  award: Pick<AwardService, 'withUserLock'>;
  check: Pick<LabCheckService, 'runSetup' | 'findPassingChecks'>;
  resources: { resolveLabResources(labId: number): Promise<LabResourcesDto> };
  maxExtensions: number;
  extendMinutes: number;
}

function defaultDeps(): LabServiceDeps {
  return {
    repo: labsRepository,
    orchestration: containerOrchestrationAdapter,
    entitlement: entitlementService,
    vpn: vpnService,
    award: awardService,
    check: labCheckService,
    resources: contentResourceService,
    maxExtensions: env.LAB_MAX_EXTENSIONS,
    extendMinutes: env.LAB_EXTEND_MINUTES,
  };
}

function labNotFound(): NotFoundError {
  return new NotFoundError('Lab not found.', [{ code: ERROR_CODES.LAB_NOT_FOUND }]);
}

export interface ProvisionOptions {
  /** Admin test-run flow: provisions draft labs and labs without a valid spec (an image is still required). */
  allowInactive?: boolean;
}

/** TTL bounds accepted by the engine (contract §5), in seconds. */
const MIN_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 43_200;
/** Engine bounds for the container size. */
const MIN_CPU = 1;
const MAX_CPU = 8;
const MIN_RAM_MB = 256;
const MAX_RAM_MB = 16_384;
/** `pwnbox_instances.disk_gb` is a legacy column: containers have no disk quota. */
const LEGACY_DISK_GB = 0;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** What the engine runs: image defaults with the lab overrides applied. */
function resolveSizing(image: LabImageRow, lab: { cpuCores: number | null; ramMb: number | null } | null): {
  cpuCores: number;
  ramMb: number;
} {
  return {
    cpuCores: clamp(lab?.cpuCores ?? image.defaultCpu, MIN_CPU, MAX_CPU),
    ramMb: clamp(lab?.ramMb ?? image.defaultRamMb, MIN_RAM_MB, MAX_RAM_MB),
  };
}

/** A provisioned, running environment (shared by lab and image instances). */
interface RunningEnvironment {
  instanceId: number;
  terminalUrl: string;
  services: LabServiceDto[];
  expiresAt: Date;
  ovpnConfigUrl: string | null;
}

interface RunProvisionInput {
  userId: number;
  image: LabImageRow;
  sizing: { cpuCores: number; ramMb: number };
  region: VpnRegion | null;
  /** `details` of the LAB_STARTED event (the lab/instance mapping lives there). */
  startedDetails: Record<string, unknown>;
  setupCommands: string[];
  /** Step list to verify with `verifyBrokenFirst`; null skips the verification. */
  verifySteps: LabSpec['steps'] | null;
  logContext: Record<string, unknown>;
}

/**
 * F6 §08 lab instance lifecycle: provision, stop, terminate, extend, active
 * status and the lab catalog. Every learner-scoped operation resolves the
 * instance through `user_id = session.userId` (IDOR mitigation); the F9
 * entitlement gate runs before provisioning; no root credential is
 * generated or returned (D27), and lab detail never exposes the stored
 * step spec beyond the allowlisted step summary (D21).
 */
export class LabService {
  constructor(private readonly deps: LabServiceDeps = defaultDeps()) {}

  /* ── Catalog (LAB-01 / LAB-02) ───────────────────────────────────────── */

  async listLabs(): Promise<LabDto[]> {
    const rows = await this.deps.repo.listLabs(false);
    return rows.map((row) => this.toLabDto(row));
  }

  async getLabDetail(labId: number, userId: number | null): Promise<LabDetailDto> {
    const lab = await this.deps.repo.findLabById(labId);
    if (!lab || !lab.isActive) {
      throw labNotFound();
    }
    const [proLab, sherlock, multiplier] = await Promise.all([
      this.deps.repo.findProLabByLabId(labId),
      this.deps.repo.findSherlockByLabId(labId),
      this.deps.repo.getPointsMultiplier(labId),
    ]);
    const [isStarted, isCompleted] = userId === null
      ? [false, false]
      : await Promise.all([
          this.deps.repo.findActiveInstanceForUser(userId, labId).then((row) => row !== null),
          this.deps.repo.hasLabCompletionEvent(userId, labId),
        ]);

    // D21: allowlist only. Checks, setup scripts, accepted answers and hints
    // stay on the server; a spec that is not runnable v3 exposes no steps.
    const parsed = proLab ? parseLabSpec(proLab.flagValues) : null;
    if (parsed?.kind === 'invalid') {
      logger.error({ labId, issues: parsed.issues }, 'Stored lab spec failed validation');
    }
    const spec = parsed?.kind === 'v3' ? parsed.spec : null;
    const steps = (spec?.steps ?? []).map((step, index) => ({
      stepId: step.id,
      taskId: step.taskId,
      position: index + 1,
      title: step.title,
      kind: step.kind,
      points: scalePoints(step.points, multiplier),
    }));
    const completionBonus = spec ? labCompletionBonus(spec, multiplier) : 0;
    const pointsAvailable = spec ? steps.reduce((sum, step) => sum + step.points, 0) + completionBonus : 0;

    const resources = await this.deps.resources.resolveLabResources(labId);
    return {
      ...this.toLabDto(lab),
      isStarted,
      isCompleted,
      mode: spec?.mode ?? null,
      scenarioIntro: spec?.scenario.intro ?? '',
      stepCount: steps.length,
      pointsAvailable,
      completionBonus,
      tasks: (spec?.tasks ?? []).map((task) => ({
        id: task.id,
        title: task.title,
        instructions: task.instructions,
        stepIds: task.steps.map((step) => step.id),
      })),
      steps,
      resources,
      sherlock: sherlock ? this.toSherlockDto(sherlock) : null,
    };
  }

  /* ── Provision (LAB-03) ───────────────────────────────────────────────── */

  async provisionInstance(
    userId: number,
    labId: number,
    region: VpnRegion | null,
    opts: ProvisionOptions = {},
  ): Promise<ProvisionInstanceDto> {
    const allowInactive = opts.allowInactive === true;
    const lab = await this.deps.repo.findLabById(labId);
    if (!lab || (!lab.isActive && !allowInactive)) {
      throw labNotFound();
    }

    const flagValues = (await this.deps.repo.findProLabByLabId(labId))?.flagValues ?? null;
    const parsed = parseLabSpec(flagValues);
    if (parsed.kind === 'invalid' && !allowInactive) {
      logger.error({ labId, issues: parsed.issues }, 'Stored lab spec failed validation');
      throw new ConflictError('This lab is misconfigured.', [{ code: ERROR_CODES.LAB_MISCONFIGURED }]);
    }
    const ready = isLabReady({
      flagValues,
      imageId: lab.imageId,
      imageIsActive: lab.imageIsActive,
    });
    // Admin test runs may use a draft (invalid or missing spec) but never a lab without an active image.
    const runnable = allowInactive ? lab.imageId !== null && lab.imageIsActive === true : ready;
    if (!runnable || lab.imageId === null) {
      throw new ConflictError('This lab is not ready yet.', [{ code: ERROR_CODES.LAB_NOT_READY }]);
    }
    const image = await this.deps.repo.findImageById(lab.imageId);
    if (!image || !image.isActive) {
      throw new ConflictError('This lab is not ready yet.', [{ code: ERROR_CODES.LAB_NOT_READY }]);
    }
    const spec = parsed.kind === 'v3' ? parsed.spec : null;

    try {
      await this.deps.entitlement.assertLabAccess(userId, labId);
    } catch (error) {
      if (error instanceof ForbiddenError) {
        throw new ForbiddenError(error.message, [{ code: ERROR_CODES.LAB_ACCESS_DENIED }]);
      }
      throw error;
    }

    const env = await this.runProvision({
      userId,
      image,
      sizing: resolveSizing(image, lab),
      region,
      startedDetails: { labId, labSlug: lab.slug, labType: lab.labType, region: region ?? null },
      setupCommands: spec?.scenario.setup ?? [],
      // The admin test-run reports a mis-broken lab through its checks; learners are protected here.
      verifySteps: !allowInactive && spec?.mode === 'break_fix' && spec.scenario.verifyBrokenFirst ? spec.steps : null,
      logContext: { labId },
    });

    return {
      instanceId: env.instanceId,
      labId,
      labSlug: lab.slug,
      status: 'running',
      hostname: null,
      assignedIp: null,
      sshPort: 22,
      terminalWsUrl: env.terminalUrl,
      services: env.services,
      expiresAt: env.expiresAt.toISOString(),
      vpnAssignment: { ovpnConfigUrl: env.ovpnConfigUrl },
    };
  }

  /**
   * Quiz terminal questions (contract §6.3): one environment per quiz attempt, started from a
   * `lab_images` row. The instance is mapped to the attempt through its LAB_STARTED event.
   */
  async provisionImageInstance(
    userId: number,
    imageId: number,
    ctx: { quizAttemptId: number; quizId: number },
    region: VpnRegion | null = null,
  ): Promise<{ instanceId: number; terminalWsUrl: string; services: LabServiceDto[]; expiresAt: string }> {
    const image = await this.deps.repo.findImageById(imageId);
    if (!image || !image.isActive) {
      throw new ConflictError('The terminal image is not available.', [{ code: ERROR_CODES.LAB_NOT_READY }]);
    }
    const env = await this.runProvision({
      userId,
      image,
      sizing: resolveSizing(image, null),
      region,
      startedDetails: { imageId, quizAttemptId: ctx.quizAttemptId, quizId: ctx.quizId, region: region ?? null },
      setupCommands: [],
      verifySteps: null,
      logContext: { imageId, quizAttemptId: ctx.quizAttemptId },
    });
    return {
      instanceId: env.instanceId,
      terminalWsUrl: env.terminalUrl,
      services: env.services,
      expiresAt: env.expiresAt.toISOString(),
    };
  }

  /** Runtime view of a live instance (terminal URL and services); null when the container is gone. */
  async describeRuntime(instanceId: number): Promise<{ terminalWsUrl: string | null; services: LabServiceDto[]; status: string | null } | null> {
    const endpoint = await this.deps.orchestration.getInstance(instanceId);
    if (!endpoint || endpoint.status === 'missing' || endpoint.status === 'terminated') {
      return null;
    }
    return { terminalWsUrl: endpoint.terminalUrl, services: endpoint.services, status: endpoint.status };
  }

  /** Entitlement gate, VPN, row + LAB_STARTED event under the user lock, then the container, setup and verification. */
  private async runProvision(input: RunProvisionInput): Promise<RunningEnvironment> {
    const { userId, image, sizing, region } = input;

    if (typeof this.deps.orchestration.assertReachable === 'function') {
      await this.deps.orchestration.assertReachable();
    }

    const ttlHours = await this.deps.entitlement.getLabTtlHours(userId);
    const ttlSeconds = clamp(ttlHours * 3600, MIN_TTL_SECONDS, MAX_TTL_SECONDS);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

    // Idempotent per user and runs before the lock: it must not hold the users row lock (contracts 0.3).
    let assignment: { assignmentId: number; vpnId: number; ovpnConfigUrl: string | null };
    try {
      assignment = await this.deps.vpn.ensureAssignmentForProvision(userId, region);
    } catch (error) {
      if (error instanceof Error && error.message === 'NO_VPN_CAPACITY') {
        throw new AppError(
          'No VPN server is available in your region right now. Please try again later.',
          HTTP_STATUS.SERVICE_UNAVAILABLE,
        );
      }
      throw error;
    }

    // Check-then-insert under the user lock (contracts 0.3, 4.1): any live instance blocks a new one.
    const instanceId = await this.deps.award.withUserLock(userId, async (tx) => {
      const active = await this.deps.repo.findAnyActiveInstanceForUser(userId, tx);
      if (active) {
        throw new ConflictError('You already have an active lab environment. Terminate it first.', [
          { code: ERROR_CODES.INSTANCE_ALREADY_ACTIVE, instanceId: active.instanceId, labId: active.labId },
        ]);
      }

      // No root credential is generated or stored: the container never used it (D27).
      const id = await this.deps.repo.insertInstance(
        {
          userId,
          vpnId: assignment.vpnId,
          hostname: null,
          assignedIp: null,
          sshPort: 22,
          ramGb: Math.max(1, Math.ceil(sizing.ramMb / 1024)),
          cpuCores: sizing.cpuCores,
          diskGb: LEGACY_DISK_GB,
          status: 'pending',
          expiresAt,
        },
        tx,
      );
      // Written in the same transaction so a crash never leaves a pending instance without its mapping.
      await this.deps.repo.insertActivity(
        { userId, activityType: 'LAB_STARTED', details: { ...input.startedDetails, instanceId: id } },
        tx,
      );
      return id;
    });

    // Network work happens after the commit and never under the lock (contracts 0.3).
    let terminalUrl = '';
    let services: LabServiceDto[] = [];
    try {
      const endpoint = await this.deps.orchestration.createInstance({
        instanceId,
        image: image.reference,
        cpuCores: sizing.cpuCores,
        ramMb: sizing.ramMb,
        shellUser: image.shellUser,
        exposedPorts: image.exposedPorts,
        requiresSysbox: image.requiresSysbox,
        ttlSeconds,
      });
      terminalUrl = endpoint.terminalUrl;
      services = endpoint.services;
      if (input.setupCommands.length > 0) {
        await this.deps.check.runSetup(instanceId, input.setupCommands);
      }
      if (input.verifySteps !== null) {
        const passing = await this.deps.check.findPassingChecks(instanceId, input.verifySteps);
        if (passing.length > 0) {
          logger.error({ ...input.logContext, instanceId, stepIds: passing }, 'Break/fix lab is not broken after setup');
          throw new ConflictError('This lab is misconfigured.', [{ code: ERROR_CODES.LAB_MISCONFIGURED }]);
        }
      }
      await this.deps.repo.updateInstanceStatus(instanceId, 'running');
    } catch (error) {
      await this.abandonProvision(userId, input.logContext, instanceId, error);
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        'The lab environment could not be provisioned. Please try again.',
        HTTP_STATUS.INTERNAL_SERVER_ERROR,
      );
    }

    return { instanceId, terminalUrl, services, expiresAt, ovpnConfigUrl: assignment.ovpnConfigUrl };
  }

  /** Rolls back a failed provision: container removed (best effort), status `error`, VPN released. */
  private async abandonProvision(
    userId: number,
    context: Record<string, unknown>,
    instanceId: number,
    error: unknown,
  ): Promise<void> {
    logger.error({ err: error, userId, ...context, instanceId }, 'Lab provisioning failed');
    try {
      await this.deps.orchestration.terminateInstance(instanceId);
    } catch (cleanupError) {
      logger.error({ err: cleanupError, instanceId }, 'Lab cleanup after failed provisioning failed');
    }
    try {
      await this.deps.repo.updateInstanceStatus(instanceId, 'error');
    } catch (statusError) {
      logger.error({ err: statusError, instanceId }, 'Could not mark the failed lab instance as error');
    }
    try {
      await this.deps.vpn.releaseAssignmentForUser(userId);
    } catch (vpnError) {
      logger.error({ err: vpnError, userId, instanceId }, 'VPN release after failed provisioning failed');
    }
  }

  /* ── Active instance (LAB-04) ─────────────────────────────────────────── */

  async getActiveInstance(userId: number): Promise<ActiveInstanceDto | null> {
    const row = await this.deps.repo.findAnyActiveInstanceForUser(userId);
    if (!row || !row.labId) {
      return null;
    }

    let endpoint: Awaited<ReturnType<ContainerOrchestrationAdapter['getInstance']>>;
    try {
      endpoint = await this.deps.orchestration.getInstance(row.instanceId);
    } catch (err) {
      logger.warn({ err, instanceId: row.instanceId }, 'Lab runtime unreachable while checking active instance');
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError(
        'Lab runtime service is currently offline. Please try again later.',
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        [{ code: ERROR_CODES.LAB_ENV_UNREACHABLE }],
      );
    }

    // Reconcile DB rows whose runtime container no longer exists (404 / missing / terminated).
    if (!endpoint || endpoint.status === 'missing' || endpoint.status === 'terminated') {
      await this.deps.repo.updateInstanceStatus(row.instanceId, 'terminated');
      await this.deps.vpn.releaseAssignmentForUser(userId);
      return null;
    }

    const lab = await this.deps.repo.findLabById(row.labId);
    return {
      instanceId: row.instanceId,
      labId: row.labId,
      labName: lab?.labName ?? 'Lab',
      slug: lab?.slug ?? '',
      status: row.status,
      hostname: row.hostname,
      assignedIp: row.assignedIp,
      sshPort: row.sshPort,
      ramGb: row.ramGb,
      cpuCores: row.cpuCores,
      diskGb: row.diskGb,
      startedAt: row.startedAt.toISOString(),
      expiresAt: row.expiresAt?.toISOString() ?? null,
      terminalWsUrl: endpoint.terminalUrl,
      services: endpoint.services,
    };
  }

  /* ── Stop (LAB-05) ────────────────────────────────────────────────────── */

  async stopInstance(userId: number, instanceId: number): Promise<StopInstanceDto> {
    await this.ownedLiveInstance(userId, instanceId);
    try {
      await this.deps.orchestration.stopInstance(instanceId);
    } catch (error) {
      logger.error({ err: error, userId, instanceId }, 'Lab stop failed');
      throw new AppError(
        'The lab environment could not be stopped. Please try again.',
        HTTP_STATUS.INTERNAL_SERVER_ERROR,
      );
    }
    await this.deps.repo.updateInstanceStatus(instanceId, 'stopped');
    return { instanceId, status: 'stopped' };
  }

  /* ── Terminate (LAB-06 / LAB-22) ──────────────────────────────────────── */

  async terminateInstance(
    userId: number,
    instanceId: number,
    reason = 'terminated by learner',
  ): Promise<TerminateInstanceDto> {
    const instance = await this.ownedLiveInstance(userId, instanceId);
    await this.terminate(instance, reason);
    return { instanceId, status: 'terminated' };
  }

  /** Shared teardown: orchestration, status, VPN release, activity event. */
  private async terminate(instance: InstanceRow, reason: string): Promise<void> {
    try {
      await this.deps.orchestration.terminateInstance(instance.instanceId);
    } catch (error) {
      const status = (error as { statusCode?: number })?.statusCode;
      if (!(error instanceof NotFoundError) && status !== HTTP_STATUS.NOT_FOUND) {
        logger.error({ err: error, instanceId: instance.instanceId }, 'Lab terminate failed');
        throw new AppError(
          'The lab environment could not be terminated. Please try again.',
          HTTP_STATUS.INTERNAL_SERVER_ERROR,
        );
      }
    }
    await this.deps.repo.updateInstanceStatus(instance.instanceId, 'terminated');
    await this.deps.vpn.releaseAssignmentForUser(instance.userId);
    await activityLogService.recordEvent(instance.userId, 'LAB_TERMINATED', {
      labId: instance.labId,
      labType: instance.labType,
      instanceId: instance.instanceId,
      reason,
    });
  }

  /* ── Extend (LAB-07) ──────────────────────────────────────────────────── */

  async extendInstance(userId: number, instanceId: number): Promise<ExtendInstanceDto> {
    const instance = await this.ownedLiveInstance(userId, instanceId);
    if (instance.expiresAt && instance.expiresAt.getTime() < Date.now()) {
      throw new ConflictError('This lab instance has already expired.');
    }

    const planLimit = await this.deps.entitlement.getExtensionLimit(userId);
    const limit = Math.min(this.deps.maxExtensions, planLimit);
    const countKey = cacheKeys.labExtendCount(instanceId);
    const used = Number((await redisClient.get(countKey)) ?? '0');
    if (used >= limit) {
      throw new ForbiddenError(
        `Your plan allows ${limit} extension${limit === 1 ? '' : 's'} per lab session.`,
      );
    }

    const base = instance.expiresAt ?? new Date();
    const newExpiresAt = new Date(base.getTime() + this.deps.extendMinutes * 60_000);
    await this.deps.repo.updateInstanceExpiry(instanceId, newExpiresAt);
    await redisClient.incr(countKey);
    await redisClient.expire(countKey, this.deps.extendMinutes * 60);

    return {
      instanceId,
      newExpiresAt: newExpiresAt.toISOString(),
      extensionsUsed: used + 1,
      extensionsRemaining: limit - used - 1,
    };
  }

  /* ── Internals ────────────────────────────────────────────────────────── */

  private async ownedLiveInstance(userId: number, instanceId: number): Promise<InstanceRow> {
    const instance = await this.deps.repo.findInstanceForUser(userId, instanceId);
    if (!instance) {
      throw new NotFoundError('Lab instance not found.', [{ code: ERROR_CODES.INSTANCE_NOT_FOUND }]);
    }
    if (instance.status === 'terminated' || instance.status === 'error') {
      throw new ConflictError('This lab instance is no longer active.');
    }
    return instance;
  }

  private toLabDto(row: LabRow): LabDto {
    return {
      labId: row.labId,
      labName: row.labName,
      slug: row.slug,
      description: row.description,
      difficultyId: row.difficultyId,
      difficultyName: row.difficultyName,
      categoryId: row.categoryId,
      categoryName: row.categoryName,
      labType: row.labType,
      isActive: row.isActive,
      isPremium: row.isPremium,
      estimatedHours: row.estimatedHours,
      networkDiagramUrl: row.networkDiagramUrl,
      isStarted: false,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toSherlockDto(row: SherlockRow) {
    return {
      sherlockId: row.sherlockId,
      labId: row.labId,
      evidenceFileUrl: row.evidenceFileUrl,
      evidenceFileSize: row.evidenceFileSize,
      fileHash: row.fileHash,
      questions: (row.questions ?? []).map((question) => ({
        id: question.id,
        text: question.text,
        hint: question.hint ?? null,
      })),
      requiredCorrectAnswers: row.requiredCorrectAnswers,
    };
  }
}

export const labService = new LabService();