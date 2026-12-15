import { AUDIT_ACTIONS } from '../../../shared/constants';
import { BadRequestError, ConflictError, NotFoundError } from '../../../shared/errors';
import { auditLogService } from '../../admin/services/audit-log.service';
import type { AdminPlanDto, BillingActor, PlanType } from '../dto/billing.dto';
import type { PlanRepository, PlanRow, PlanUpdate } from '../repositories/plan.repository';
import { planRepository } from '../repositories/plan.repository';
import { planService } from './plan.service';
import type { PlanService } from './plan.service';

/** Fields an admin may change. `planType`, ids and audit columns are never writable. */
export interface UpdatePlanInput {
  displayName?: string;
  description?: string | null;
  monthlyPriceUsd?: number;
  annualPriceUsd?: number;
  seatLimit?: number;
  labTtlHours?: number;
  premiumLabsAccess?: boolean;
  premiumCoursesAccess?: boolean;
  labExtensionAllowed?: boolean;
  aiMentorAccess?: boolean;
  certificatesIncluded?: boolean;
  downloadableResources?: boolean;
  prioritySupport?: boolean;
  stripePriceIdMonthly?: string | null;
  stripePriceIdAnnual?: string | null;
  isActive?: boolean;
  isPublic?: boolean;
  sortOrder?: number;
}

export interface AdminPlanServiceDeps {
  repo: Pick<PlanRepository, 'listAll' | 'findByType' | 'update' | 'countActiveSubscriptions'>;
  plans: Pick<PlanService, 'refresh'>;
  audit: Pick<typeof auditLogService, 'record'>;
}

function defaultDeps(): AdminPlanServiceDeps {
  return { repo: planRepository, plans: planService, audit: auditLogService };
}

const MONEY_FIELDS = new Set(['monthlyPriceUsd', 'annualPriceUsd']);

function toDto(row: PlanRow, activeSubscriptions: number): AdminPlanDto {
  return {
    planId: row.planId,
    planType: row.planType,
    displayName: row.displayName,
    description: row.description,
    monthlyPriceUsd: Number.parseFloat(row.monthlyPriceUsd),
    annualPriceUsd: Number.parseFloat(row.annualPriceUsd),
    seatLimit: row.seatLimit,
    available: row.isActive,
    isActive: row.isActive,
    isPublic: row.isPublic,
    sortOrder: row.sortOrder,
    stripePriceIdMonthly: row.stripePriceIdMonthly,
    stripePriceIdAnnual: row.stripePriceIdAnnual,
    activeSubscriptions,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt.toISOString(),
    features: {
      premiumLabsAccess: row.premiumLabsAccess,
      premiumCoursesAccess: row.premiumCoursesAccess,
      labTtlHours: row.labTtlHours,
      labExtensionAllowed: row.labExtensionAllowed,
      aiMentorAccess: row.aiMentorAccess,
      certificatesIncluded: row.certificatesIncluded,
      downloadableResources: row.downloadableResources,
      prioritySupport: row.prioritySupport,
    },
  };
}

/** Plan management for platform admins: every change is validated against the whole row and audited. */
export class AdminPlanService {
  constructor(private readonly deps: AdminPlanServiceDeps = defaultDeps()) {}

  async list(): Promise<AdminPlanDto[]> {
    const [rows, counts] = await Promise.all([
      this.deps.repo.listAll(),
      this.deps.repo.countActiveSubscriptions(),
    ]);
    return rows.map((row) => toDto(row, counts[row.planType]));
  }

  async update(
    planType: PlanType,
    actor: BillingActor,
    input: UpdatePlanInput,
  ): Promise<AdminPlanDto> {
    const row = await this.deps.repo.findByType(planType);
    if (!row) {
      throw new NotFoundError('This plan does not exist.');
    }

    const monthly = input.monthlyPriceUsd ?? Number.parseFloat(row.monthlyPriceUsd);
    const annual = input.annualPriceUsd ?? Number.parseFloat(row.annualPriceUsd);
    const isActive = input.isActive ?? row.isActive;
    const monthlyId =
      input.stripePriceIdMonthly === undefined
        ? row.stripePriceIdMonthly
        : input.stripePriceIdMonthly;
    const annualId =
      input.stripePriceIdAnnual === undefined ? row.stripePriceIdAnnual : input.stripePriceIdAnnual;

    if (annual > monthly * 12 + 0.001) {
      throw new BadRequestError('The annual price cannot be more than twelve monthly payments.');
    }
    if (monthly === 0 && annual !== 0) {
      throw new BadRequestError('A plan with a free monthly price must also be free annually.');
    }
    if (planType === 'free') {
      if (monthly !== 0 || annual !== 0) {
        throw new BadRequestError('The Free plan stays free.');
      }
      if (!isActive) {
        throw new BadRequestError(
          'The Free plan is the platform default and cannot be switched off.',
        );
      }
      if (monthlyId || annualId) {
        throw new BadRequestError('The Free plan has no Stripe price.');
      }
    } else if (monthly === 0 && annual === 0 && (monthlyId || annualId)) {
      throw new BadRequestError('A free price does not use a Stripe price id.');
    }
    if (input.isActive === false && row.isActive) {
      const counts = await this.deps.repo.countActiveSubscriptions();
      if (counts[planType] > 0) {
        throw new ConflictError(
          'PLAN_IN_USE: This plan has active subscriptions. Hide it from the pricing page instead of switching it off.',
        );
      }
    }

    const fields: PlanUpdate = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input) as Array<[keyof UpdatePlanInput, unknown]>) {
      if (value === undefined) continue;
      const current = row[key as keyof PlanRow];
      const next = MONEY_FIELDS.has(key) ? (value as number).toFixed(2) : value;
      if (current === next) continue;
      (fields as Record<string, unknown>)[key] = next;
      before[key] = MONEY_FIELDS.has(key) ? Number.parseFloat(String(current)) : current;
      after[key] = value;
    }
    if (Object.keys(fields).length === 0) {
      const counts = await this.deps.repo.countActiveSubscriptions();
      return toDto(row, counts[planType]);
    }

    await this.deps.repo.update(planType, { ...fields, updatedBy: actor.userId });
    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.UPDATE_PLAN,
      targetType: 'plan',
      targetId: row.planId,
      changes: { planType, before, after },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });
    await this.deps.plans.refresh();

    const [fresh, counts] = await Promise.all([
      this.deps.repo.findByType(planType),
      this.deps.repo.countActiveSubscriptions(),
    ]);
    if (!fresh) {
      throw new NotFoundError('Plan could not be loaded.');
    }
    return toDto(fresh, counts[planType]);
  }
}

export const adminPlanService = new AdminPlanService();
