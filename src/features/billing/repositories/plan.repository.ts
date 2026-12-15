import { and, asc, count, eq, gt, or, isNull } from 'drizzle-orm';
import { db } from '../../../app/database';
import { plans, subscriptions } from '../../../app/database/schema';
import type { PlanType } from '../dto/billing.dto';

export type PlanRow = typeof plans.$inferSelect;

export type PlanUpdate = Partial<Omit<PlanRow, 'planId' | 'planType' | 'createdAt' | 'updatedAt'>>;

/** Data access for the `plans` catalog. Rows are never deleted; tiers are switched off instead. */
export class PlanRepository {
  async listAll(): Promise<PlanRow[]> {
    return db.select().from(plans).orderBy(asc(plans.sortOrder), asc(plans.planId));
  }

  async findByType(planType: PlanType): Promise<PlanRow | null> {
    const [row] = await db.select().from(plans).where(eq(plans.planType, planType)).limit(1);
    return row ?? null;
  }

  async update(planType: PlanType, fields: PlanUpdate): Promise<void> {
    await db.update(plans).set(fields).where(eq(plans.planType, planType));
  }

  /** Active, unexpired subscriptions per tier (the same definition the entitlement gate uses). */
  async countActiveSubscriptions(): Promise<Record<PlanType, number>> {
    const rows = await db
      .select({ planType: subscriptions.planType, n: count() })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.isActive, true),
          or(isNull(subscriptions.endDate), gt(subscriptions.endDate, new Date())),
        ),
      )
      .groupBy(subscriptions.planType);
    const out: Record<PlanType, number> = { free: 0, premium: 0, enterprise: 0, student: 0 };
    for (const r of rows) out[r.planType] = Number(r.n);
    return out;
  }
}

export const planRepository = new PlanRepository();
