import { MOCK_GUI_PORTS } from '../../content/services/lab-mock-gui-ports';
import { and, asc, eq, inArray, max, ne, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '../../../app/database';
import {
  academyCourses,
  activityLogs,
  labs,
  lessons,
  modules,
  proLabs,
  sherlocks,
  trackContent,
  tracks,
} from '../../../app/database/schema';
import { BadRequestError, ConflictError, ERROR_CODES, NotFoundError, ValidationError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { auditLogService } from '../../admin/services/audit-log.service';
import { AUDIT_ACTIONS } from '../../../shared/constants';
import type {
  AdminLabDetailDto,
  AdminLabDto,
  AdminLabExportDto,
  AdminLabSaveDto,
  AdminLabUsageDto,
  AdminTestRunDto,
  AdminTrackContentDto,
  AdminTrackDetailDto,
  AdminTrackDto,
  CreateLabInput,
  CreateTrackInput,
  LabInstanceStatus,
  LabSpecStatus,
  UpdateLabInput,
  UpdateTrackInput,
} from '../dto/labs.dto';
import type { LabSpec, LabSpecIssue, LabSpecV3 } from '../dto/lab-spec.dto';
import type { ContainerOrchestrationAdapter } from '../adapters/container-orchestration.adapter';
import { containerOrchestrationAdapter } from '../adapters/container-orchestration.adapter';
import type { LabService } from './LabService';
import { labService } from './LabService';
import type { LabCheckService } from './LabCheckService';
import { labCheckService, labCompletionBonus } from './LabCheckService';
import type { LabRow, LabsRepository } from '../repositories/labs.repository';
import { labsRepository } from '../repositories/labs.repository';
import {
  isLabReady,
  labSpecV3Schema,
  lintLabSpec,
  parseLabSpec,
  toLabSpecIssues,
  toStoredSpec,
} from '../validators/lab-spec.validator';
import { deleteResourcesForOwner } from '../../content';

export interface AdminActor {
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AdminLabServiceDeps {
  repo: Pick<
    LabsRepository,
    | 'listLabs'
    | 'findLabById'
    | 'countLabUsage'
    | 'setLabActive'
    | 'listAllInstances'
    | 'findInstanceById'
    | 'findInstanceForUser'
    | 'findAnyActiveInstanceForUser'
    | 'findImageById'
    | 'findWalkthroughMd'
    | 'updateInstanceStatus'
    | 'getPointsMultiplier'
  >;
  orchestration: Pick<ContainerOrchestrationAdapter, 'terminateInstance'>;
  checks: Pick<LabCheckService, 'evaluate' | 'runSetup'>;
  labs: Pick<LabService, 'provisionInstance' | 'terminateInstance' | 'describeRuntime'>;
}

function defaultDeps(): AdminLabServiceDeps {
  return {
    repo: labsRepository,
    orchestration: containerOrchestrationAdapter,
    checks: labCheckService,
    labs: labService,
  };
}

/** Validated v3 spec as stored in `pro_labs.flag_values` (zod output, JSON-column compatible). */
type StoredLabSpec = z.output<typeof labSpecV3Schema>;

/** Transaction handle (same alias as the labs repository). */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The shared pool handle or a transaction handle. */
type DbOrTx = typeof db | Tx;

/** Network range written to every `pro_labs` row (legacy column). */
const LAB_NETWORK_IP_RANGE = '172.17.0.0/16';

/** Admin test-run output is truncated; the full output is never returned or stored. */
const CHECK_OUTPUT_MAX_CHARACTERS = 4096;

export interface LabSpecValidationResult {
  valid: boolean;
  issues: LabSpecIssue[];
  warnings: string[];
}

export interface AdminTestRunInput {
  stepId: string;
  reset?: boolean;
}

/** Stored spec read: `parseLabSpec` outcome flattened for the admin DTOs. */
interface StoredSpecState {
  status: LabSpecStatus;
  spec: LabSpec | null;
  raw: unknown;
  issues: LabSpecIssue[];
}

function crashAudit(
  actor: AdminActor,
  action: string,
  targetType: string,
  targetId: number,
  changes: Record<string, unknown>,
): void {
  void auditLogService
    .record({
      adminUserId: actor.userId,
      action,
      targetType,
      targetId,
      changes,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    })
    .catch((err: unknown) => logger.warn({ err, action }, 'Audit write failed'));
}

/** MySQL duplicate key (`ER_DUP_ENTRY`), also when wrapped by the query layer. */
function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  const cause = (error as { cause?: unknown }).cause;
  return code === 'ER_DUP_ENTRY' || (cause !== undefined && isDuplicateKeyError(cause));
}

function truncateOutput(value: string): string {
  return value.length > CHECK_OUTPUT_MAX_CHARACTERS ? value.slice(0, CHECK_OUTPUT_MAX_CHARACTERS) : value;
}

function readStoredSpec(raw: unknown): StoredSpecState {
  const parsed = parseLabSpec(raw);
  switch (parsed.kind) {
    case 'v3':
      return { status: 'v3', spec: parsed.spec, raw, issues: [] };
    case 'missing':
      return { status: 'missing', spec: null, raw, issues: [] };
    case 'invalid':
      return { status: 'invalid', spec: null, raw, issues: parsed.issues };
  }
}

/** Lowercase kebab slug of a lab name (3..90 characters). */
function slugifyName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90)
    .replace(/-+$/g, '');
  return base.length >= 3 ? base : `lab-${base || 'new'}`;
}

function countSteps(spec: LabSpecV3): number {
  return spec.tasks.reduce((sum, task) => sum + task.steps.length, 0);
}

function liveInstancesConflict(liveInstances: number): ConflictError {
  return new ConflictError(
    `${liveInstances} learner environment${liveInstances === 1 ? ' is' : 's are'} running this lab. Confirm to save anyway.`,
    [{ code: ERROR_CODES.LAB_IN_USE, liveInstances }],
  );
}

/** Zod-validates an admin spec; a failure is 422 `LAB_SPEC_INVALID` with the issues after the code. */
function parseStoredSpec(raw: unknown): StoredLabSpec {
  const parsed = labSpecV3Schema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError('The lab spec is invalid.', [
      { code: ERROR_CODES.LAB_SPEC_INVALID },
      ...toLabSpecIssues(parsed.error),
    ]);
  }
  return parsed.data;
}

/**
 * F6 §08 admin surface (contracts §6.2): lab catalog administration, the step
 * spec editor, the publish gate, test checks, track curation and instance
 * control. Every mutation is audited with the `crashAudit` pattern. Gated by
 * `platform.labs.manage` / `platform.labs.admin` at the router.
 */
export class AdminLabService {
  constructor(private readonly deps: AdminLabServiceDeps = defaultDeps()) {}

  /* ── Lab catalog administration ──────────────────────────────────────── */

  async listLabs(): Promise<AdminLabDto[]> {
    const rows = await this.deps.repo.listLabs(true);
    return Promise.all(
      rows.map(async (row) => {
        const [stored, usage] = await Promise.all([
          this.loadStoredSpec(row.labId),
          this.deps.repo.countLabUsage(row.labId),
        ]);
        return this.toAdminLabDto(row, stored, usage);
      }),
    );
  }

  /** Alias kept for `AdminLabController` until the admin labs router replaces it. */
  async listLabsAdmin(): Promise<AdminLabDto[]> {
    return this.listLabs();
  }

  async getLab(labId: number): Promise<AdminLabDetailDto> {
    const row = await this.requireLab(labId);
    const [stored, usage, walkthroughMd, pointsMultiplier] = await Promise.all([
      this.loadStoredSpec(labId),
      this.deps.repo.countLabUsage(labId),
      this.deps.repo.findWalkthroughMd(labId),
      this.deps.repo.getPointsMultiplier(labId),
    ]);
    return {
      ...this.toAdminLabDto(row, stored, usage),
      spec: stored.spec ? toStoredSpec(stored.spec) : null,
      specIssues: stored.issues,
      walkthroughMd,
      scoring: {
        pointsMultiplier,
        completionBonusBase: stored.spec ? stored.spec.completionBonus : null,
        completionBonusScaled: stored.spec ? labCompletionBonus(stored.spec, pointsMultiplier) : null,
      },
    };
  }

  /** Live editor validation. Never throws: invalid input is reported as issues. */
  validateSpec(raw: unknown): LabSpecValidationResult {
    const parsed = labSpecV3Schema.safeParse(raw);
    if (!parsed.success) {
      return { valid: false, issues: toLabSpecIssues(parsed.error), warnings: [] };
    }
    return { valid: true, issues: [], warnings: lintLabSpec(parsed.data) };
  }

  /**
   * Saves the spec (upserts `pro_labs`). Warns when a saved step id disappears
   * while learners have passed it. With live instances the save needs `confirm`
   * (409 `LAB_IN_USE` carrying `liveInstances`).
   */
  async saveSpec(
    actor: AdminActor,
    labId: number,
    rawSpec: unknown,
    confirm = false,
  ): Promise<AdminLabSaveDto> {
    const lab = await this.requireLab(labId);
    if (lab.labType === 'sherlock') {
      throw new ValidationError('Sherlock labs do not have a step spec.');
    }
    const spec = parseStoredSpec(rawSpec);
    const liveInstances = await this.assertConfirmedIfLive(labId, confirm);
    const previous = await this.loadStoredSpec(labId);
    const removedWarnings = await this.removedStepWarnings(labId, previous.spec, spec);
    const warnings = [
      ...removedWarnings,
      ...lintLabSpec(spec, await this.imagePortsFor(spec, lab.imageId)),
    ];

    await this.upsertProLabRow(db, {
      labId,
      networkIpRange: LAB_NETWORK_IP_RANGE,
      totalMachines: 1,
      spec,
    });
    crashAudit(actor, AUDIT_ACTIONS.SAVE_LAB_SPEC, 'lab', labId, {
      taskCount: spec.tasks.length,
      stepCount: countSteps(spec),
      warningCount: warnings.length,
    });
    return { lab: await this.getLab(labId), warnings, liveInstances };
  }

  /**
   * Publish gate. Activating needs `isLabReady`: a valid v3 spec, an image set and
   * that image active (409 `LAB_NOT_READY`).
   */
  async setActive(
    actor: AdminActor,
    labId: number,
    isActive: boolean,
  ): Promise<{ labId: number; isActive: boolean }> {
    const lab = await this.requireLab(labId);
    if (isActive) {
      const stored = await this.loadStoredSpec(labId);
      if (!isLabReady({ flagValues: stored.raw, imageId: lab.imageId, imageIsActive: lab.imageIsActive })) {
        throw new ConflictError('The lab is not ready: it needs a valid spec and an active image.', [
          { code: ERROR_CODES.LAB_NOT_READY },
        ]);
      }
    }
    await this.deps.repo.setLabActive(labId, isActive);
    crashAudit(actor, AUDIT_ACTIONS.PUBLISH_LAB, 'lab', labId, { isActive });
    return { labId, isActive };
  }

  /** Alias kept for `AdminLabController`. */
  async publishLab(
    actor: AdminActor,
    labId: number,
    isActive: boolean,
  ): Promise<{ labId: number; isActive: boolean }> {
    return this.setActive(actor, labId, isActive);
  }

  /** One transaction for `labs` and its `pro_labs` or `sherlocks` row (D13). */
  async createLab(actor: AdminActor, input: CreateLabInput): Promise<AdminLabDetailDto> {
    if (input.labType === 'sherlock' && input.spec !== undefined) {
      throw new ValidationError('Sherlock labs do not have a step spec.');
    }
    const spec = input.spec === undefined || input.spec === null ? null : parseStoredSpec(input.spec);
    await this.assertImageExists(input.imageId);
    const slug = input.slug ?? (await this.uniqueSlug(slugifyName(input.labName)));
    await this.assertLabIdentityAvailable(slug, input.labName);

    const labId = await this.runLabWrite(async (tx) => {
      const inserted = await tx.insert(labs).values({
        labName: input.labName,
        slug,
        description: input.description ?? null,
        difficultyId: input.difficultyId,
        categoryId: input.categoryId ?? null,
        labType: input.labType,
        isActive: false,
        isPremium: input.isPremium ?? false,
        estimatedHours: input.estimatedHours ?? 0,
        networkDiagramUrl: input.networkDiagramUrl ?? null,
        imageId: input.labType === 'sherlock' ? null : input.imageId ?? null,
        cpuCores: input.cpuCores ?? null,
        ramMb: input.ramMb ?? null,
        walkthroughMd: input.walkthroughMd ?? null,
      });
      const newLabId = inserted[0]?.insertId;
      if (!newLabId) {
        throw new Error('Failed to create lab.');
      }

      if (input.labType === 'sherlock') {
        if (input.sherlockConfig) {
          await tx.insert(sherlocks).values({
            labId: newLabId,
            evidenceFileUrl: input.sherlockConfig.evidenceFileUrl ?? null,
            evidenceFileSize: input.sherlockConfig.evidenceFileSize ?? null,
            fileHash: input.sherlockConfig.fileHash ?? null,
            questions: input.sherlockConfig.questions,
            answers: input.sherlockConfig.answers,
            requiredCorrectAnswers: input.sherlockConfig.requiredCorrectAnswers,
          });
        }
      } else {
        await this.upsertProLabRow(tx, {
          labId: newLabId,
          networkIpRange: LAB_NETWORK_IP_RANGE,
          totalMachines: 1,
          spec,
        });
      }
      return newLabId;
    });

    crashAudit(actor, AUDIT_ACTIONS.CREATE_LAB, 'lab', labId, {
      labName: input.labName,
      slug,
      labType: input.labType,
    });
    return this.getLab(labId);
  }

  /**
   * Partial update of the lab row and, when sent, its spec (one transaction). Changing the spec,
   * image or sizing while learners run the lab needs `confirm` (409 `LAB_IN_USE`).
   */
  async updateLab(
    actor: AdminActor,
    labId: number,
    input: UpdateLabInput,
    confirm = false,
  ): Promise<AdminLabSaveDto> {
    const before = await this.requireLab(labId);
    if (input.sherlockConfig && before.labType !== 'sherlock') {
      throw new ValidationError('sherlockConfig applies only to sherlock labs.');
    }
    if (before.labType === 'sherlock' && input.spec !== undefined) {
      throw new ValidationError('Sherlock labs do not have a step spec.');
    }
    if (input.slug !== undefined || input.labName !== undefined) {
      await this.assertLabIdentityAvailable(
        input.slug ?? before.slug,
        input.labName ?? before.labName,
        labId,
      );
    }
    if (input.imageId !== undefined && input.imageId !== before.imageId) {
      await this.assertImageExists(input.imageId);
    }
    const spec = input.spec === undefined ? undefined : parseStoredSpec(input.spec);

    const affectsRuntime =
      spec !== undefined ||
      (input.imageId !== undefined && input.imageId !== before.imageId) ||
      (input.cpuCores !== undefined && input.cpuCores !== before.cpuCores) ||
      (input.ramMb !== undefined && input.ramMb !== before.ramMb);
    const liveInstances = affectsRuntime
      ? await this.assertConfirmedIfLive(labId, confirm)
      : (await this.deps.repo.countLabUsage(labId)).activeInstances;

    const patch = {
      labName: input.labName,
      slug: input.slug,
      description: input.description,
      difficultyId: input.difficultyId,
      categoryId: input.categoryId,
      isPremium: input.isPremium,
      estimatedHours: input.estimatedHours,
      networkDiagramUrl: input.networkDiagramUrl,
      imageId: input.imageId,
      cpuCores: input.cpuCores,
      ramMb: input.ramMb,
      walkthroughMd: input.walkthroughMd,
    };
    const definedPatch = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );

    let warnings: string[] = [];
    if (spec !== undefined) {
      const previous = await this.loadStoredSpec(labId);
      warnings = [
        ...(await this.removedStepWarnings(labId, previous.spec, spec)),
        ...lintLabSpec(spec, await this.imagePortsFor(spec, input.imageId !== undefined ? input.imageId : before.imageId)),
      ];
    }

    await this.runLabWrite(async (tx) => {
      if (Object.keys(definedPatch).length > 0) {
        await tx.update(labs).set(definedPatch).where(eq(labs.labId, labId));
      }
      if (spec !== undefined) {
        await this.upsertProLabRow(tx, {
          labId,
          networkIpRange: LAB_NETWORK_IP_RANGE,
          totalMachines: 1,
          spec,
        });
      }
      if (input.sherlockConfig) {
        await tx
          .update(sherlocks)
          .set({
            evidenceFileUrl: input.sherlockConfig.evidenceFileUrl ?? null,
            evidenceFileSize: input.sherlockConfig.evidenceFileSize ?? null,
            fileHash: input.sherlockConfig.fileHash ?? null,
            questions: input.sherlockConfig.questions,
            answers: input.sherlockConfig.answers,
            requiredCorrectAnswers: input.sherlockConfig.requiredCorrectAnswers,
          })
          .where(eq(sherlocks.labId, labId));
      }
      return labId;
    });

    crashAudit(actor, AUDIT_ACTIONS.UPDATE_LAB, 'lab', labId, {
      ...definedPatch,
      walkthroughMd: input.walkthroughMd === undefined ? undefined : '[updated]',
      specUpdated: spec !== undefined,
    });
    return { lab: await this.getLab(labId), warnings, liveInstances };
  }

  /** Copies a lab (inactive, "(copy)" name, unique slug) with its image, sizing, walkthrough and spec. */
  async duplicateLab(actor: AdminActor, labId: number): Promise<AdminLabDetailDto> {
    const source = await this.requireLab(labId);
    if (source.labType === 'sherlock') {
      throw new ValidationError('Sherlock labs cannot be duplicated.');
    }
    const [stored, walkthroughMd] = await Promise.all([
      this.loadStoredSpec(labId),
      this.deps.repo.findWalkthroughMd(labId),
    ]);
    const labName = await this.uniqueCopyName(source.labName);
    const slug = await this.uniqueSlug(slugifyName(`${source.slug}-copy`));

    const newLabId = await this.runLabWrite(async (tx) => {
      const inserted = await tx.insert(labs).values({
        labName,
        slug,
        description: source.description,
        difficultyId: source.difficultyId,
        categoryId: source.categoryId,
        labType: source.labType,
        isActive: false,
        isPremium: source.isPremium,
        estimatedHours: source.estimatedHours,
        networkDiagramUrl: source.networkDiagramUrl,
        imageId: source.imageId,
        cpuCores: source.cpuCores,
        ramMb: source.ramMb,
        walkthroughMd,
      });
      const id = inserted[0]?.insertId;
      if (!id) {
        throw new Error('Failed to duplicate lab.');
      }
      await this.upsertProLabRow(tx, {
        labId: id,
        networkIpRange: LAB_NETWORK_IP_RANGE,
        totalMachines: 1,
        spec: stored.spec ? toStoredSpec(stored.spec) : null,
      });
      return id;
    });
    crashAudit(actor, AUDIT_ACTIONS.CREATE_LAB, 'lab', newLabId, { duplicatedFrom: labId, slug });
    return this.getLab(newLabId);
  }

  /** The lab as a seed `lab.json` (contract §7) plus its walkthrough markdown. */
  async exportLab(labId: number): Promise<AdminLabExportDto> {
    const row = await this.requireLab(labId);
    const [stored, walkthroughMd] = await Promise.all([
      this.loadStoredSpec(labId),
      this.deps.repo.findWalkthroughMd(labId),
    ]);
    return {
      lab: {
        slug: row.slug,
        title: row.labName,
        description: row.description ?? '',
        difficulty: row.difficultyName ?? 'Medium',
        estimatedHours: row.estimatedHours,
        image: row.imageName,
        ...(row.cpuCores !== null ? { cpuCores: row.cpuCores } : {}),
        ...(row.ramMb !== null ? { ramMb: row.ramMb } : {}),
        spec: stored.spec ? toStoredSpec(stored.spec) : null,
      },
      walkthroughMd,
    };
  }

  /** Refused while any module item uses the lab or learners have LAB_* events on it. */
  async deleteLab(actor: AdminActor, labId: number): Promise<{ labId: number }> {
    const lab = await this.requireLab(labId);
    const usage = await this.deps.repo.countLabUsage(labId);
    if (usage.itemIds.length > 0) {
      throw new ConflictError('The lab is used by a module item.', [{ code: ERROR_CODES.LAB_IN_USE }]);
    }
    if (usage.activeInstances > 0 || usage.learnersWithProgress > 0) {
      throw new ConflictError('The lab has learner data and cannot be deleted.', [
        { code: ERROR_CODES.LAB_HAS_LEARNER_DATA },
      ]);
    }
    await db.transaction(async (tx) => {
      await deleteResourcesForOwner('lab', labId, tx);
      await tx.delete(labs).where(eq(labs.labId, labId));
    });
    crashAudit(actor, AUDIT_ACTIONS.DELETE_LAB, 'lab', labId, {
      slug: lab.slug,
      labName: lab.labName,
    });
    return { labId };
  }

  /**
   * Runs one step on the admin's own environment (contract §6.3). `reset` (or no live environment)
   * provisions a fresh one, which runs `scenario.setup` (and `verifyBrokenFirst` is NOT enforced here
   * so a mis-broken lab can still be debugged). Then the `setup` of every step BEFORE the target runs
   * in order, then the target's setup and its check. Nothing is recorded as learner progress.
   */
  async testRun(actor: AdminActor, labId: number, input: AdminTestRunInput): Promise<AdminTestRunDto> {
    await this.requireLab(labId);
    const stored = await this.loadStoredSpec(labId);
    if (!stored.spec) {
      throw new ConflictError('The lab spec is not ready.', [{ code: ERROR_CODES.LAB_NOT_READY }]);
    }
    const steps = stored.spec.steps;
    const targetIndex = steps.findIndex((candidate) => candidate.id === input.stepId);
    if (targetIndex === -1) {
      throw new NotFoundError('Step not found.', [{ code: ERROR_CODES.STEP_NOT_FOUND }]);
    }
    const target = steps[targetIndex];
    if (!target.check) {
      throw new ValidationError('Question steps have no check to test.');
    }

    let instance = await this.deps.repo.findAnyActiveInstanceForUser(actor.userId);
    if (instance && instance.labId !== labId) {
      throw new ConflictError('You already have an active lab environment. Terminate it first.', [
        { code: ERROR_CODES.INSTANCE_ALREADY_ACTIVE, instanceId: instance.instanceId, labId: instance.labId },
      ]);
    }
    let runtime: Awaited<ReturnType<AdminLabServiceDeps['labs']['describeRuntime']>> = null;
    if (instance && !input.reset && instance.status === 'running') {
      runtime = await this.deps.labs.describeRuntime(instance.instanceId);
    }

    let fresh = false;
    let instanceId: number;
    let terminalWsUrl: string;
    let services: AdminTestRunDto['services'];
    if (instance && runtime) {
      instanceId = instance.instanceId;
      terminalWsUrl = runtime.terminalWsUrl ?? '';
      services = runtime.services;
    } else {
      if (instance) {
        await this.deps.labs.terminateInstance(actor.userId, instance.instanceId, 'admin test-run reset');
        instance = null;
      }
      const provisioned = await this.deps.labs.provisionInstance(actor.userId, labId, null, { allowInactive: true });
      fresh = true;
      instanceId = provisioned.instanceId;
      terminalWsUrl = provisioned.terminalWsUrl;
      services = provisioned.services;
    }

    const ranSetupFor: string[] = [];
    for (const step of steps.slice(0, targetIndex + 1)) {
      if (step.setup.length > 0) {
        await this.deps.checks.runSetup(instanceId, step.setup);
        ranSetupFor.push(step.id);
      }
    }
    const outcome = await this.deps.checks.evaluate(instanceId, target.check);
    crashAudit(actor, AUDIT_ACTIONS.TEST_LAB_CHECK, 'lab', labId, {
      instanceId,
      stepId: input.stepId,
      passed: outcome.passed,
      fresh,
    });
    return {
      passed: outcome.passed,
      reason: outcome.reason,
      output: truncateOutput(`${outcome.stdout}${outcome.stderr}`),
      exitCode: outcome.exitCode,
      statusCode: outcome.statusCode,
      durationMs: outcome.durationMs,
      ranSetupFor,
      stepId: input.stepId,
      instanceId,
      fresh,
      terminalWsUrl,
      services,
    };
  }

  /* ── Track administration (C1: track content is courses only) ─────────── */

  async listTracksAdmin(): Promise<AdminTrackDto[]> {
    return this.loadAdminTracks();
  }

  async getTrack(trackId: number): Promise<AdminTrackDetailDto> {
    const track = await this.requireTrack(trackId);
    return { ...track, content: await this.loadTrackContent(trackId) };
  }

  /** The single track of the platform: 409 `SINGLE_TRACK_ONLY` when one already exists. */
  async createTrack(actor: AdminActor, input: CreateTrackInput): Promise<AdminTrackDetailDto> {
    const [existing] = await db.select({ trackId: tracks.trackId }).from(tracks).limit(1);
    if (existing) {
      throw new ConflictError('Only one track is supported.', [{ code: ERROR_CODES.SINGLE_TRACK_ONLY }]);
    }
    await this.assertTrackIdentityAvailable(input.slug, input.trackName);

    const trackId = await this.runTrackWrite(async (tx) => {
      const inserted = await tx.insert(tracks).values({
        trackName: input.trackName,
        slug: input.slug,
        description: input.description ?? null,
        difficultyId: input.difficultyId,
        categoryId: input.categoryId ?? null,
        isPremium: input.isPremium ?? false,
        isActive: true,
        totalLabs: 0,
      });
      const newTrackId = inserted[0]?.insertId;
      if (!newTrackId) {
        throw new Error('Failed to create track.');
      }
      return newTrackId;
    });

    crashAudit(actor, AUDIT_ACTIONS.CREATE_TRACK, 'track', trackId, {
      trackName: input.trackName,
      slug: input.slug,
    });
    return this.getTrack(trackId);
  }

  async updateTrack(actor: AdminActor, trackId: number, input: UpdateTrackInput): Promise<AdminTrackDetailDto> {
    await this.requireTrack(trackId);
    if (input.slug !== undefined || input.trackName !== undefined) {
      await this.assertTrackIdentityAvailable(input.slug, input.trackName, trackId);
    }
    const patch = {
      trackName: input.trackName,
      slug: input.slug,
      description: input.description,
      difficultyId: input.difficultyId,
      categoryId: input.categoryId,
      isActive: input.isActive,
      isPremium: input.isPremium,
    };
    const definedPatch = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );
    if (Object.keys(definedPatch).length > 0) {
      await this.runTrackWrite(async (tx) => {
        await tx.update(tracks).set(definedPatch).where(eq(tracks.trackId, trackId));
        return trackId;
      });
    }
    crashAudit(actor, AUDIT_ACTIONS.UPDATE_TRACK, 'track', trackId, definedPatch);
    return this.getTrack(trackId);
  }

  /** Appends a course to the track (409 `TRACK_CONTENT_EXISTS`, 404 `COURSE_NOT_FOUND`). */
  async attachTrackContent(
    actor: AdminActor,
    trackId: number,
    input: { courseId: number; required: boolean },
  ): Promise<AdminTrackDetailDto> {
    await this.requireTrack(trackId);
    const [course] = await db
      .select({ courseId: academyCourses.courseId })
      .from(academyCourses)
      .where(eq(academyCourses.courseId, input.courseId))
      .limit(1);
    if (!course) {
      throw new NotFoundError('Course not found.', [{ code: ERROR_CODES.COURSE_NOT_FOUND }]);
    }

    await this.runTrackWrite(async (tx) => {
      if (await this.findTrackCourse(tx, trackId, input.courseId)) {
        throw new ConflictError('The course is already in this track.', [
          { code: ERROR_CODES.TRACK_CONTENT_EXISTS },
        ]);
      }
      const [last] = await tx
        .select({ value: max(trackContent.displayOrder) })
        .from(trackContent)
        .where(and(eq(trackContent.trackId, trackId), eq(trackContent.contentType, 'course')));
      await tx.insert(trackContent).values({
        trackId,
        contentType: 'course',
        contentId: input.courseId,
        displayOrder: (last?.value ?? 0) + 1,
        required: input.required,
      });
      await this.recomputeTotalLabs(tx, trackId);
      return trackId;
    });

    crashAudit(actor, AUDIT_ACTIONS.ATTACH_TRACK_CONTENT, 'track', trackId, {
      courseId: input.courseId,
      required: input.required,
    });
    return this.getTrack(trackId);
  }

  /** Toggles the `required` flag of an attached course (404 `TRACK_CONTENT_NOT_FOUND`). */
  async updateTrackContent(
    actor: AdminActor,
    trackId: number,
    courseId: number,
    input: { required: boolean },
  ): Promise<AdminTrackDetailDto> {
    await this.requireTrack(trackId);
    await this.runTrackWrite(async (tx) => {
      await this.requireTrackCourse(tx, trackId, courseId);
      await tx
        .update(trackContent)
        .set({ required: input.required })
        .where(
          and(
            eq(trackContent.trackId, trackId),
            eq(trackContent.contentType, 'course'),
            eq(trackContent.contentId, courseId),
          ),
        );
      return trackId;
    });

    crashAudit(actor, AUDIT_ACTIONS.UPDATE_TRACK_CONTENT, 'track', trackId, {
      courseId,
      required: input.required,
    });
    return this.getTrack(trackId);
  }

  /** Detaches a course and compacts `display_order` (404 `TRACK_CONTENT_NOT_FOUND`). */
  async detachTrackContent(actor: AdminActor, trackId: number, courseId: number): Promise<AdminTrackDetailDto> {
    await this.requireTrack(trackId);
    await this.runTrackWrite(async (tx) => {
      await this.requireTrackCourse(tx, trackId, courseId);
      await tx
        .delete(trackContent)
        .where(
          and(
            eq(trackContent.trackId, trackId),
            eq(trackContent.contentType, 'course'),
            eq(trackContent.contentId, courseId),
          ),
        );
      const remaining = await tx
        .select({ contentId: trackContent.contentId })
        .from(trackContent)
        .where(and(eq(trackContent.trackId, trackId), eq(trackContent.contentType, 'course')))
        .orderBy(asc(trackContent.displayOrder));
      for (const [index, row] of remaining.entries()) {
        await tx
          .update(trackContent)
          .set({ displayOrder: index + 1 })
          .where(
            and(
              eq(trackContent.trackId, trackId),
              eq(trackContent.contentType, 'course'),
              eq(trackContent.contentId, row.contentId),
            ),
          );
      }
      await this.recomputeTotalLabs(tx, trackId);
      return trackId;
    });

    crashAudit(actor, AUDIT_ACTIONS.DETACH_TRACK_CONTENT, 'track', trackId, { courseId });
    return this.getTrack(trackId);
  }

  /** Reorders the track courses; the list must be exactly the attached set (422 `REORDER_SET_MISMATCH`). */
  async reorderTrackContent(
    actor: AdminActor,
    trackId: number,
    courseIds: number[],
  ): Promise<AdminTrackDetailDto> {
    await this.requireTrack(trackId);
    await this.runTrackWrite(async (tx) => {
      const current = await tx
        .select({ contentId: trackContent.contentId })
        .from(trackContent)
        .where(and(eq(trackContent.trackId, trackId), eq(trackContent.contentType, 'course')));
      const attached = new Set(current.map((row) => row.contentId));
      const requested = new Set(courseIds);
      const exact =
        requested.size === courseIds.length &&
        courseIds.length === attached.size &&
        courseIds.every((id) => attached.has(id));
      if (!exact) {
        throw new ValidationError('The reorder list must name every course of the track exactly once.', [
          { code: ERROR_CODES.REORDER_SET_MISMATCH },
        ]);
      }
      for (const [index, courseId] of courseIds.entries()) {
        await tx
          .update(trackContent)
          .set({ displayOrder: index + 1 })
          .where(
            and(
              eq(trackContent.trackId, trackId),
              eq(trackContent.contentType, 'course'),
              eq(trackContent.contentId, courseId),
            ),
          );
      }
      return trackId;
    });

    crashAudit(actor, AUDIT_ACTIONS.REORDER_TRACK_CONTENT, 'track', trackId, { courseIds });
    return this.getTrack(trackId);
  }

  /* ── Instance administration ─────────────────────────────────────────── */

  async listInstancesAdmin(
    page: number,
    pageSize: number,
    filters: { status?: LabInstanceStatus; search?: string } = {},
  ): Promise<{ instances: Array<Record<string, unknown>>; total: number; page: number; pageSize: number }> {
    const result = await this.deps.repo.listAllInstances(
      page,
      pageSize,
      filters.status ?? null,
      filters.search ?? null,
    );
    return {
      instances: result.rows.map((instance) => ({
        instanceId: instance.instanceId,
        userId: instance.userId,
        username: instance.username,
        labId: instance.labId,
        labName: instance.labName,
        labType: instance.labType,
        hostname: instance.hostname,
        assignedIp: instance.assignedIp,
        sshPort: instance.sshPort,
        ramGb: instance.ramGb,
        cpuCores: instance.cpuCores,
        diskGb: instance.diskGb,
        status: instance.status,
        startedAt: instance.startedAt.toISOString(),
        expiresAt: instance.expiresAt?.toISOString() ?? null,
        terminatedAt: instance.terminatedAt?.toISOString() ?? null,
        vpnId: instance.vpnId,
      })),
      total: result.total,
      page,
      pageSize,
    };
  }

  async terminateInstanceAdmin(
    actor: AdminActor,
    instanceId: number,
    reason = 'terminated by administrator',
  ): Promise<{ instanceId: number; status: 'terminated' }> {
    const instance = await this.deps.repo.findInstanceById(instanceId);
    if (!instance) {
      throw new NotFoundError('Lab instance not found.');
    }
    try {
      await this.deps.orchestration.terminateInstance(instanceId);
    } catch (error) {
      logger.error({ err: error, instanceId }, 'Admin lab terminate failed');
      throw new BadRequestError('The lab environment could not be terminated.');
    }
    await this.deps.repo.updateInstanceStatus(instanceId, 'terminated');
    crashAudit(actor, AUDIT_ACTIONS.TERMINATE_INSTANCE, 'pwnbox_instance', instanceId, { reason });
    return { instanceId, status: 'terminated' };
  }

  /* ── Helpers: labs ───────────────────────────────────────────────────── */

  private async requireLab(labId: number): Promise<LabRow> {
    const row = await this.deps.repo.findLabById(labId);
    if (!row) {
      throw new NotFoundError('Lab not found.', [{ code: ERROR_CODES.LAB_NOT_FOUND }]);
    }
    return row;
  }

  /** Reads the stored step spec of a lab (`pro_labs.flag_values`, missing when there is no row). */
  private async loadStoredSpec(labId: number): Promise<StoredSpecState> {
    const rows = await db
      .select({ storedSpec: sql<unknown>`pro_labs.flag_values` })
      .from(proLabs)
      .where(eq(proLabs.labId, labId))
      .limit(1);
    return readStoredSpec(rows[0]?.storedSpec ?? null);
  }

  /** Slug and title are both unique across labs. */
  private async assertLabIdentityAvailable(slug: string, labName: string, excludeLabId?: number): Promise<void> {
    const [owner] = await db
      .select({ labId: labs.labId })
      .from(labs)
      .where(
        and(
          or(eq(labs.slug, slug), eq(labs.labName, labName)),
          excludeLabId === undefined ? undefined : ne(labs.labId, excludeLabId),
        ),
      )
      .limit(1);
    if (owner) {
      throw new ConflictError('A lab with this slug or title already exists.', [
        { code: ERROR_CODES.SLUG_TAKEN },
      ]);
    }
  }

  /** Runs a lab write in one transaction; a duplicate key becomes 409 `SLUG_TAKEN`. */
  private async runLabWrite<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await db.transaction(work);
    } catch (error: unknown) {
      if (isDuplicateKeyError(error)) {
        throw new ConflictError('A lab with this slug or title already exists.', [
          { code: ERROR_CODES.SLUG_TAKEN },
        ]);
      }
      throw error;
    }
  }

  /**
   * Upserts the lab's `pro_labs` row. The JSON column is written with a bound
   * parameter; `required_root_count` is always the step count (C§6.2), and a
   * null spec leaves the lab without steps (`missing`).
   */
  private async upsertProLabRow(
    executor: DbOrTx,
    input: { labId: number; networkIpRange: string | null; totalMachines: number; spec: LabSpecV3 | null },
  ): Promise<void> {
    const specJson = input.spec === null ? null : JSON.stringify(input.spec);
    const requiredRootCount = input.spec ? countSteps(input.spec) : 0;
    await executor.execute(sql`
      INSERT INTO pro_labs (lab_id, network_ip_range, total_machines, required_root_count, flag_values)
      VALUES (${input.labId}, ${input.networkIpRange}, ${input.totalMachines}, ${requiredRootCount}, CAST(${specJson} AS JSON))
      ON DUPLICATE KEY UPDATE
        flag_values = VALUES(flag_values),
        required_root_count = VALUES(required_root_count)
    `);
  }

  /** Warnings for saved step ids that disappeared while learners had passed them. */
  private async removedStepWarnings(
    labId: number,
    previous: LabSpec | null,
    next: StoredLabSpec,
  ): Promise<string[]> {
    if (!previous) {
      return [];
    }
    const nextIds = new Set(next.tasks.flatMap((task) => task.steps.map((step) => step.id)));
    const removedIds = previous.steps.map((step) => step.id).filter((id) => !nextIds.has(id));
    const warnings: string[] = [];
    for (const stepId of removedIds) {
      const passers = await this.countStepPassers(labId, stepId);
      if (passers > 0) {
        warnings.push(`Step ${stepId} was removed or renamed; ${passers} learners passed it`);
      }
    }
    return warnings;
  }

  /** Distinct learners with a LAB_STEP_PASSED event for one step (activity_logs is the only source). */
  private async countStepPassers(labId: number, stepId: string): Promise<number> {
    const rows = await db
      .select({ total: sql<number>`count(distinct ${activityLogs.userId})` })
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.activityType, 'LAB_STEP_PASSED'),
          sql`json_extract(${activityLogs.details}, '$.labId') = ${labId}`,
          sql`json_unquote(json_extract(${activityLogs.details}, '$.stepId')) = ${stepId}`,
        ),
      );
    return Number(rows[0]?.total ?? 0);
  }

  /** 409 `LAB_IN_USE` (with `liveInstances`) when learners run the lab and the admin did not confirm. */
  private async assertConfirmedIfLive(labId: number, confirm: boolean): Promise<number> {
    const { activeInstances } = await this.deps.repo.countLabUsage(labId);
    if (activeInstances > 0 && !confirm) {
      throw liveInstancesConflict(activeInstances);
    }
    return activeInstances;
  }

  /** Exposed ports of the lab image, read only when the spec names a service port (for the lint warning). */
  private async imagePortsFor(spec: LabSpecV3, imageId: number | null | undefined): Promise<number[] | undefined> {
    const namesPort =
      spec.surface?.servicePort !== undefined ||
      spec.tasks.some((task) => task.steps.some((step) => step.servicePort !== undefined));
    if (!namesPort || imageId === null || imageId === undefined) {
      return undefined;
    }
    const image = await this.deps.repo.findImageById(imageId);
    return image ? [...image.exposedPorts.map((entry) => entry.port), ...MOCK_GUI_PORTS.map((entry) => entry.port)] : undefined;
  }

  private async assertImageExists(imageId: number | null | undefined): Promise<void> {
    if (imageId === null || imageId === undefined) {
      return;
    }
    const image = await this.deps.repo.findImageById(imageId);
    if (!image) {
      throw new NotFoundError('Lab image not found.', [{ code: ERROR_CODES.LAB_IMAGE_NOT_FOUND }]);
    }
  }

  /** `base`, `base-2`, `base-3`... the first slug no lab uses. */
  private async uniqueSlug(base: string): Promise<string> {
    const rows = await db
      .select({ slug: labs.slug })
      .from(labs)
      .where(sql`${labs.slug} = ${base} OR ${labs.slug} LIKE ${`${base}-%`}`);
    const taken = new Set(rows.map((row) => row.slug));
    if (!taken.has(base)) {
      return base;
    }
    for (let suffix = 2; suffix < 10_000; suffix += 1) {
      const candidate = `${base}-${suffix}`;
      if (!taken.has(candidate)) {
        return candidate;
      }
    }
    throw new ConflictError('Could not generate a unique lab slug.', [{ code: ERROR_CODES.SLUG_TAKEN }]);
  }

  /** `<name> (copy)`, `<name> (copy 2)`... within the 100 character name limit. */
  private async uniqueCopyName(name: string): Promise<string> {
    const rows = await db
      .select({ labName: labs.labName })
      .from(labs)
      .where(sql`${labs.labName} LIKE ${`${name.slice(0, 80)}%`}`);
    const taken = new Set(rows.map((row) => row.labName));
    for (let n = 1; n < 1000; n += 1) {
      const suffix = n === 1 ? ' (copy)' : ` (copy ${n})`;
      const candidate = `${name.slice(0, 100 - suffix.length)}${suffix}`;
      if (!taken.has(candidate)) {
        return candidate;
      }
    }
    throw new ConflictError('Could not generate a unique lab name.', [{ code: ERROR_CODES.SLUG_TAKEN }]);
  }

  private toAdminLabDto(row: LabRow, stored: StoredSpecState, usage: AdminLabUsageDto): AdminLabDto {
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
      imageId: row.imageId,
      imageName: row.imageName,
      cpuCores: row.cpuCores,
      ramMb: row.ramMb,
      hasWalkthrough: row.hasWalkthrough,
      specStatus: stored.status,
      taskCount: stored.spec?.tasks.length ?? 0,
      stepCount: stored.spec?.steps.length ?? 0,
      ready: isLabReady({ flagValues: stored.raw, imageId: row.imageId, imageIsActive: row.imageIsActive }),
      usage,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /* ── Helpers: tracks ─────────────────────────────────────────────────── */

  private async requireTrack(trackId: number): Promise<AdminTrackDto> {
    const [track] = await this.loadAdminTracks(trackId);
    if (!track) {
      throw new NotFoundError('Track not found.');
    }
    return track;
  }

  /** Track rows with their course counts (`courseCount` counts course content rows). */
  private async loadAdminTracks(trackId?: number): Promise<AdminTrackDto[]> {
    const rows = await db
      .select()
      .from(tracks)
      .where(trackId === undefined ? undefined : eq(tracks.trackId, trackId))
      .orderBy(asc(tracks.trackName));
    const counts = await db
      .select({ trackId: trackContent.trackId, total: sql<number>`count(*)` })
      .from(trackContent)
      .where(
        and(
          eq(trackContent.contentType, 'course'),
          trackId === undefined ? undefined : eq(trackContent.trackId, trackId),
        ),
      )
      .groupBy(trackContent.trackId);
    const countByTrack = new Map(counts.map((row) => [row.trackId, Number(row.total)]));
    return rows.map((row) => ({
      trackId: row.trackId,
      trackName: row.trackName,
      slug: row.slug,
      description: row.description,
      difficultyId: row.difficultyId,
      categoryId: row.categoryId,
      isActive: row.isActive,
      isPremium: row.isPremium,
      totalLabs: row.totalLabs,
      courseCount: countByTrack.get(row.trackId) ?? 0,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  /** Attached courses in display order with their module and item counts. */
  private async loadTrackContent(trackId: number): Promise<AdminTrackContentDto[]> {
    const rows = await db
      .select({
        courseId: academyCourses.courseId,
        title: academyCourses.title,
        isPublished: academyCourses.isPublished,
        displayOrder: trackContent.displayOrder,
        required: trackContent.required,
      })
      .from(trackContent)
      .innerJoin(academyCourses, eq(academyCourses.courseId, trackContent.contentId))
      .where(and(eq(trackContent.trackId, trackId), eq(trackContent.contentType, 'course')))
      .orderBy(asc(trackContent.displayOrder));
    if (rows.length === 0) {
      return [];
    }
    const courseIds = rows.map((row) => row.courseId);
    const moduleRows = await db
      .select({ courseId: modules.courseId, total: sql<number>`count(*)` })
      .from(modules)
      .where(inArray(modules.courseId, courseIds))
      .groupBy(modules.courseId);
    const itemRows = await db
      .select({ courseId: modules.courseId, total: sql<number>`count(*)` })
      .from(lessons)
      .innerJoin(modules, eq(modules.moduleId, lessons.moduleId))
      .where(inArray(modules.courseId, courseIds))
      .groupBy(modules.courseId);
    const moduleCounts = new Map(moduleRows.map((row) => [row.courseId, Number(row.total)]));
    const itemCounts = new Map(itemRows.map((row) => [row.courseId, Number(row.total)]));
    return rows.map((row) => ({
      courseId: row.courseId,
      title: row.title,
      isPublished: row.isPublished,
      displayOrder: row.displayOrder,
      required: row.required,
      moduleCount: moduleCounts.get(row.courseId) ?? 0,
      itemCount: itemCounts.get(row.courseId) ?? 0,
    }));
  }

  /** Track name and slug are unique. */
  private async assertTrackIdentityAvailable(slug?: string, trackName?: string, excludeTrackId?: number): Promise<void> {
    const conditions = [
      slug === undefined ? undefined : eq(tracks.slug, slug),
      trackName === undefined ? undefined : eq(tracks.trackName, trackName),
    ].filter((condition): condition is NonNullable<typeof condition> => condition !== undefined);
    if (conditions.length === 0) {
      return;
    }
    const [owner] = await db
      .select({ trackId: tracks.trackId })
      .from(tracks)
      .where(
        and(
          or(...conditions),
          excludeTrackId === undefined ? undefined : ne(tracks.trackId, excludeTrackId),
        ),
      )
      .limit(1);
    if (owner) {
      throw new ConflictError('A track with this slug or name already exists.', [
        { code: ERROR_CODES.SLUG_TAKEN },
      ]);
    }
  }

  /** Runs a track write in one transaction; a duplicate key becomes 409 `SLUG_TAKEN`. */
  private async runTrackWrite<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await db.transaction(work);
    } catch (error: unknown) {
      if (isDuplicateKeyError(error)) {
        throw new ConflictError('A track with this slug or name already exists.', [
          { code: ERROR_CODES.SLUG_TAKEN },
        ]);
      }
      throw error;
    }
  }

  private async findTrackCourse(executor: DbOrTx, trackId: number, courseId: number): Promise<boolean> {
    const [row] = await executor
      .select({ contentId: trackContent.contentId })
      .from(trackContent)
      .where(
        and(
          eq(trackContent.trackId, trackId),
          eq(trackContent.contentType, 'course'),
          eq(trackContent.contentId, courseId),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  private async requireTrackCourse(executor: DbOrTx, trackId: number, courseId: number): Promise<void> {
    if (!(await this.findTrackCourse(executor, trackId, courseId))) {
      throw new NotFoundError('The course is not in this track.', [
        { code: ERROR_CODES.TRACK_CONTENT_NOT_FOUND },
      ]);
    }
  }

  /**
   * `tracks.total_labs` = distinct active labs used by lab items of the track's
   * courses. Recomputed inside the same transaction as every content change.
   */
  private async recomputeTotalLabs(executor: DbOrTx, trackId: number): Promise<number> {
    const [row] = await executor
      .select({ total: sql<number>`count(distinct ${labs.labId})` })
      .from(trackContent)
      .innerJoin(modules, eq(modules.courseId, trackContent.contentId))
      .innerJoin(lessons, eq(lessons.moduleId, modules.moduleId))
      .innerJoin(labs, eq(labs.labId, lessons.labId))
      .where(
        and(
          eq(trackContent.trackId, trackId),
          eq(trackContent.contentType, 'course'),
          eq(lessons.contentType, 'lab'),
          eq(labs.isActive, true),
        ),
      );
    const totalLabs = Number(row?.total ?? 0);
    await executor.update(tracks).set({ totalLabs }).where(eq(tracks.trackId, trackId));
    return totalLabs;
  }
}

export const adminLabService = new AdminLabService();
