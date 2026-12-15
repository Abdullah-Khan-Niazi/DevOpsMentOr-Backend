import { describe, expect, it, vi } from 'vitest';
import { PlanService } from '../../../src/features/billing/services/plan.service';
import { AdminPlanService } from '../../../src/features/billing/services/admin-plan.service';
import type { PlanRow } from '../../../src/features/billing/repositories/plan.repository';

function row(over: Partial<PlanRow> & Pick<PlanRow, 'planType'>): PlanRow {
  return {
    planId: 1,
    displayName: over.planType,
    description: null,
    monthlyPriceUsd: '19.00',
    annualPriceUsd: '190.00',
    seatLimit: 10,
    labTtlHours: 4,
    premiumLabsAccess: true,
    premiumCoursesAccess: true,
    labExtensionAllowed: true,
    aiMentorAccess: true,
    certificatesIncluded: true,
    downloadableResources: true,
    prioritySupport: false,
    stripePriceIdMonthly: 'price_secret_monthly',
    stripePriceIdAnnual: null,
    isActive: true,
    isPublic: true,
    sortOrder: 0,
    updatedBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

describe('PlanService (database-backed catalog)', () => {
  const rows = [
    row({
      planType: 'free',
      planId: 1,
      monthlyPriceUsd: '0.00',
      annualPriceUsd: '0.00',
      seatLimit: 0,
      sortOrder: 0,
    }),
    row({ planType: 'premium', planId: 2, sortOrder: 1 }),
    row({
      planType: 'student',
      planId: 3,
      isPublic: false,
      monthlyPriceUsd: '9.00',
      annualPriceUsd: '90.00',
      seatLimit: 50,
      sortOrder: 2,
    }),
    row({
      planType: 'enterprise',
      planId: 4,
      isActive: false,
      monthlyPriceUsd: '99.00',
      annualPriceUsd: '990.00',
      seatLimit: 100,
      sortOrder: 3,
    }),
  ];
  const service = new PlanService({ repo: { listAll: vi.fn().mockResolvedValue(rows) } });

  it('serves only active, public tiers in order and never exposes Stripe ids', async () => {
    await service.refresh();
    const catalog = service.getCatalog();
    expect(catalog.plans.map((p) => p.planType)).toEqual(['free', 'premium']);
    expect(JSON.stringify(catalog)).not.toContain('price_');
  });

  it('keeps hidden and switched-off tiers resolvable for existing subscribers', async () => {
    await service.refresh();
    expect(service.getTier('student').monthlyPriceUsd).toBe(9);
    expect(service.getTier('enterprise').available).toBe(false);
    expect(service.resolvePrice('enterprise', 'annual')).toBe(990);
    expect(service.getSeatLimit('student')).toBe(50);
    expect(service.getSeatLimit('free')).toBe(0);
  });

  it('exposes the configured Stripe price id and nothing when unset', async () => {
    await service.refresh();
    expect(service.getStripePriceId('premium', 'monthly')).toBe('price_secret_monthly');
    expect(service.getStripePriceId('premium', 'annual')).toBeNull();
  });

  it('fails loudly instead of guessing when no catalog was ever loaded', () => {
    expect(() => new PlanService({ repo: { listAll: vi.fn() } }).getTier('premium')).toThrow(
      'Unknown plan tier',
    );
  });

  it('keeps the last good catalog when a refresh fails', async () => {
    const repo = {
      listAll: vi.fn().mockResolvedValueOnce(rows).mockRejectedValueOnce(new Error('db down')),
    };
    const s = new PlanService({ repo });
    await s.refresh();
    await expect(s.refresh()).rejects.toThrow('db down');
    expect(s.getTier('premium').monthlyPriceUsd).toBe(19);
  });
});

describe('AdminPlanService', () => {
  const actor = { userId: 1, ipAddress: '127.0.0.1', userAgent: 'test' };
  function setup(current: PlanRow, subs = 0) {
    const state = { row: current };
    const repo = {
      listAll: vi.fn(async () => [state.row]),
      findByType: vi.fn(async () => state.row),
      update: vi.fn(async (_t: string, f: Partial<PlanRow>) => {
        state.row = { ...state.row, ...f };
      }),
      countActiveSubscriptions: vi.fn(async () => ({
        free: 0,
        premium: subs,
        enterprise: 0,
        student: 0,
      })),
    };
    const plans = { refresh: vi.fn(async () => undefined) };
    const audit = { record: vi.fn(async () => undefined) };
    return { service: new AdminPlanService({ repo, plans, audit } as never), repo, plans, audit };
  }

  it('saves a change, audits before and after, and refreshes the catalog', async () => {
    const { service, repo, plans, audit } = setup(row({ planType: 'premium' }));
    const out = await service.update('premium', actor, {
      monthlyPriceUsd: 21,
      annualPriceUsd: 210,
    });
    expect(out.monthlyPriceUsd).toBe(21);
    expect(repo.update).toHaveBeenCalledWith(
      'premium',
      expect.objectContaining({ monthlyPriceUsd: '21.00', updatedBy: 1 }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update_plan',
        changes: {
          planType: 'premium',
          before: { monthlyPriceUsd: 19, annualPriceUsd: 190 },
          after: { monthlyPriceUsd: 21, annualPriceUsd: 210 },
        },
      }),
    );
    expect(plans.refresh).toHaveBeenCalledOnce();
  });

  it('writes and audits nothing when no value actually changes', async () => {
    const { service, repo, audit } = setup(row({ planType: 'premium' }));
    await service.update('premium', actor, { monthlyPriceUsd: 19 });
    expect(repo.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('rejects an annual price above twelve monthly payments and protects the Free plan', async () => {
    const paid = setup(row({ planType: 'premium' }));
    await expect(paid.service.update('premium', actor, { annualPriceUsd: 300 })).rejects.toThrow(
      'twelve monthly',
    );
    const free = setup(
      row({
        planType: 'free',
        monthlyPriceUsd: '0.00',
        annualPriceUsd: '0.00',
        stripePriceIdMonthly: null,
      }),
    );
    await expect(
      free.service.update('free', actor, { monthlyPriceUsd: 1, annualPriceUsd: 1 }),
    ).rejects.toThrow('stays free');
    await expect(free.service.update('free', actor, { isActive: false })).rejects.toThrow(
      'cannot be switched off',
    );
    await expect(
      free.service.update('free', actor, { stripePriceIdMonthly: 'price_abcdef12' }),
    ).rejects.toThrow('no Stripe price');
  });

  it('refuses to switch off a tier that still has active subscriptions', async () => {
    const { service, repo } = setup(row({ planType: 'premium' }), 3);
    await expect(service.update('premium', actor, { isActive: false })).rejects.toThrow(
      'PLAN_IN_USE',
    );
    expect(repo.update).not.toHaveBeenCalled();
    await expect(service.update('premium', actor, { isPublic: false })).resolves.toMatchObject({
      isPublic: false,
    });
  });
});
