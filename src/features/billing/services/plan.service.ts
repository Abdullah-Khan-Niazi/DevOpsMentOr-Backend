import { logger } from '../../../shared/logger';
import type { BillingCycle, PlanCatalogDto, PlanTierDto, PlanType } from '../dto/billing.dto';
import type { PlanRepository, PlanRow } from '../repositories/plan.repository';
import { planRepository } from '../repositories/plan.repository';

/** How often a running process re-reads the catalog, so a price edited through another instance is picked up. */
export const PLAN_CACHE_TTL_MS = 30_000;

function num(value: string | number): number {
  return typeof value === 'number' ? value : Number.parseFloat(value);
}

function toTier(row: PlanRow): PlanTierDto {
  return {
    planType: row.planType,
    displayName: row.displayName,
    description: row.description,
    monthlyPriceUsd: num(row.monthlyPriceUsd),
    annualPriceUsd: num(row.annualPriceUsd),
    seatLimit: row.seatLimit,
    available: row.isActive,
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

export interface PlanServiceDeps {
  repo: Pick<PlanRepository, 'listAll'>;
}

function defaultDeps(): PlanServiceDeps {
  return { repo: planRepository };
}

/**
 * F9 §08 plan catalog (contract §05 PlanTier interface), configured in the `plans` table and edited by
 * platform admins (see `AdminPlanService`).
 *
 * Pricing, entitlement and seat lookups are synchronous and called from many services, so the rows are
 * held in memory: loaded before the server listens, replaced right after every admin edit and re-read
 * on a short interval so several processes converge. If a refresh fails the last good catalog stays in
 * use; if there never was one, lookups fail loudly instead of guessing a price.
 */
export class PlanService {
  private rows = new Map<PlanType, PlanRow>();
  private order: PlanType[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: PlanServiceDeps = defaultDeps()) {}

  /** Replaces the cached catalog from the database. */
  async refresh(): Promise<void> {
    this.load(await this.deps.repo.listAll());
  }

  /** Replaces the cached catalog from rows already read (also the seam used by tests). */
  load(rows: readonly PlanRow[]): void {
    this.rows = new Map(rows.map((row) => [row.planType, row]));
    this.order = rows.map((row) => row.planType);
  }

  /** Loads the catalog (throws if the database cannot be read) and keeps it fresh. */
  async start(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => {
      this.refresh().catch((err: unknown) =>
        logger.warn({ err }, 'Plan catalog refresh failed; keeping the last one'),
      );
    }, PLAN_CACHE_TTL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** BIL-01: the public catalog. Only active, public tiers, in display order; no Stripe ids. */
  getCatalog(): PlanCatalogDto {
    const plans = this.order
      .map((type) => this.rows.get(type))
      .filter((row): row is PlanRow => row !== undefined && row.isActive && row.isPublic)
      .map(toTier);
    return { plans, currency: 'USD' };
  }

  /** Any tier, including hidden or switched-off ones: existing subscribers keep theirs. */
  getTier(planType: PlanType): PlanTierDto {
    const row = this.rows.get(planType);
    if (!row) {
      throw new Error(`Unknown plan tier: ${planType}`);
    }
    return toTier(row);
  }

  /** Resolves the pre-discount price for a plan + billing cycle. */
  resolvePrice(planType: PlanType, billingCycle: BillingCycle): number {
    const tier = this.getTier(planType);
    return billingCycle === 'annual' ? tier.annualPriceUsd : tier.monthlyPriceUsd;
  }

  /** Per-plan seat allowance. An unknown tier has no seats. */
  getSeatLimit(planType: PlanType): number {
    return this.rows.get(planType)?.seatLimit ?? 0;
  }

  /** The Stripe price id an admin configured for a tier and cycle, if any (the env variable is the fallback). */
  getStripePriceId(planType: PlanType, billingCycle: BillingCycle): string | null {
    const row = this.rows.get(planType);
    const id = billingCycle === 'annual' ? row?.stripePriceIdAnnual : row?.stripePriceIdMonthly;
    return id ? id : null;
  }
}

export const planService = new PlanService();
