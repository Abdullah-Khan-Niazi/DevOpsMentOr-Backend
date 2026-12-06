import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError, NotFoundError } from '../../../src/shared/errors';
import {
  OrgBillingService,
  type OrgBillingServiceDeps,
} from '../../../src/features/billing/services/org-billing.service';
import type {
  OrderInvoiceRow,
  SubscriptionRow,
} from '../../../src/features/billing/repositories/billing.repository';

type MockedRepo = { [K in keyof OrgBillingServiceDeps['repo']]: ReturnType<typeof vi.fn> };
interface MockedDeps {
  repo: MockedRepo;
  entitlement: { getOrgSeatUsage: ReturnType<typeof vi.fn> };
}

const ORG_SUB: SubscriptionRow = {
  subscriptionId: 21,
  userId: 7,
  organizationId: 3,
  planName: 'Enterprise',
  planType: 'enterprise',
  stripeSubscriptionId: 'sub_org',
  startDate: new Date('2026-01-01T00:00:00.000Z'),
  endDate: new Date('2027-01-01T00:00:00.000Z'),
  autoRenew: true,
  isActive: true,
  cancelledAt: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

const ORDER: OrderInvoiceRow = {
  orderId: 5,
  userId: 7,
  subscriptionId: 21,
  orderNumber: 'DM-ORD-2026-000005',
  totalAmount: '990.00',
  discountAmount: '0.00',
  taxAmount: '0.00',
  finalAmount: '990.00',
  currency: 'USD',
  status: 'paid',
  paymentMethodId: null,
  stripePaymentIntentId: null,
  paidAt: new Date('2026-01-01T00:00:00.000Z'),
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  invoiceId: 8,
  invoiceNumber: 'DM-INV-2026-000008',
};

function makeDeps(): MockedDeps {
  return {
    repo: {
      getOrgId: vi.fn(async () => 3),
      getActiveMembershipRole: vi.fn(async () => 'org_admin'),
      getOrganizationSummary: vi.fn(async () => ({
        organizationId: 3,
        name: 'Acme',
        billingEmail: 'billing@acme.test',
      })),
      findActiveOrgSubscription: vi.fn(async () => ORG_SUB),
      listOrdersByOrganization: vi.fn(async () => ({ rows: [ORDER], total: 23 })),
      findInvoiceOwnedByOrganization: vi.fn(async () => null),
      hasActivePaymentMethod: vi.fn(async () => true),
    },
    entitlement: { getOrgSeatUsage: vi.fn(async () => ({ limit: 100, used: 40 })) },
  };
}

function build(deps: MockedDeps): OrgBillingService {
  return new OrgBillingService(deps as unknown as OrgBillingServiceDeps);
}

describe('OrgBillingService.getOverview (BIL-23)', () => {
  it('returns 404 when the caller has no organization, and never lists invoices', async () => {
    const deps = makeDeps();
    deps.repo.getOrgId.mockResolvedValue(null);
    await expect(build(deps).getOverview(9, 1, 10)).rejects.toBeInstanceOf(NotFoundError);
    expect(deps.repo.listOrdersByOrganization).not.toHaveBeenCalled();
    expect(deps.repo.findActiveOrgSubscription).not.toHaveBeenCalled();
  });

  it('scopes every read to the org resolved from the caller session', async () => {
    const deps = makeDeps();
    await build(deps).getOverview(7, 1, 10);
    expect(deps.repo.getOrgId).toHaveBeenCalledWith(7);
    expect(deps.repo.getOrganizationSummary).toHaveBeenCalledWith(3);
    expect(deps.repo.findActiveOrgSubscription).toHaveBeenCalledWith(3);
    expect(deps.repo.listOrdersByOrganization).toHaveBeenCalledWith(3, 1, 10);
    expect(deps.entitlement.getOrgSeatUsage).toHaveBeenCalledWith(3, 'enterprise');
  });

  it('computes available seats and plan renewal', async () => {
    const deps = makeDeps();
    const overview = await build(deps).getOverview(7, 1, 10);
    expect(overview.organization).toEqual({ id: 3, name: 'Acme', billingEmail: 'billing@acme.test' });
    expect(overview.seats).toEqual({ limit: 100, used: 40, available: 60 });
    expect(overview.plan).toMatchObject({
      planType: 'enterprise',
      status: 'active',
      renewsAt: '2027-01-01T00:00:00.000Z',
      cancelAtPeriodEnd: false,
    });
    expect(overview.paymentMethodOnFile).toBe(true);
    expect(deps.repo.hasActivePaymentMethod).toHaveBeenCalledWith(7);
    expect(overview.portalAvailable).toBe(true);
  });

  it('never reports negative availability when the org is over its seat limit', async () => {
    const deps = makeDeps();
    deps.entitlement.getOrgSeatUsage.mockResolvedValue({ limit: 10, used: 14 });
    const overview = await build(deps).getOverview(7, 1, 10);
    expect(overview.seats).toEqual({ limit: 10, used: 14, available: 0 });
  });

  it('marks a cancelled plan as ending at period end with no renewal date', async () => {
    const deps = makeDeps();
    deps.repo.findActiveOrgSubscription.mockResolvedValue({
      ...ORG_SUB,
      autoRenew: false,
      cancelledAt: new Date('2026-06-01T00:00:00.000Z'),
    });
    const overview = await build(deps).getOverview(7, 1, 10);
    expect(overview.plan).toMatchObject({ status: 'canceling', renewsAt: null, cancelAtPeriodEnd: true });
  });

  it('returns an empty plan with zero seats when the org has no active subscription', async () => {
    const deps = makeDeps();
    deps.repo.findActiveOrgSubscription.mockResolvedValue(null);
    deps.repo.listOrdersByOrganization.mockResolvedValue({ rows: [], total: 0 });
    deps.entitlement.getOrgSeatUsage.mockResolvedValue({ limit: 5, used: 6 });
    const overview = await build(deps).getOverview(7, 1, 10);
    expect(overview.plan).toBeNull();
    expect(overview.seats).toEqual({ limit: 0, used: 6, available: 0 });
    expect(overview.paymentMethodOnFile).toBe(false);
    expect(overview.portalAvailable).toBe(false);
    expect(deps.repo.hasActivePaymentMethod).not.toHaveBeenCalled();
  });

  it('refuses a caller whose role in the resolved org is not org admin', async () => {
    const deps = makeDeps();
    deps.repo.getActiveMembershipRole.mockResolvedValue('org_student');
    await expect(build(deps).getOverview(7, 1, 10)).rejects.toBeInstanceOf(ForbiddenError);
    expect(deps.repo.getActiveMembershipRole).toHaveBeenCalledWith(7, 3);
    expect(deps.repo.listOrdersByOrganization).not.toHaveBeenCalled();
  });

  it('allows a pre-backfill admin with no membership row (permission already checked)', async () => {
    const deps = makeDeps();
    deps.repo.getActiveMembershipRole.mockResolvedValue(null);
    await expect(build(deps).getOverview(7, 1, 10)).resolves.toMatchObject({ organization: { id: 3 } });
  });

  it('only offers the portal to the admin who purchased a Stripe-backed plan', async () => {
    const deps = makeDeps();
    const otherAdmin = await build(deps).getOverview(8, 1, 10);
    expect(otherAdmin.portalAvailable).toBe(false);

    deps.repo.findActiveOrgSubscription.mockResolvedValue({ ...ORG_SUB, stripeSubscriptionId: null });
    const manual = await build(deps).getOverview(7, 1, 10);
    expect(manual.portalAvailable).toBe(false);
  });

  it('paginates org invoices with page and pageSize', async () => {
    const deps = makeDeps();
    const overview = await build(deps).getOverview(7, 3, 5);
    expect(deps.repo.listOrdersByOrganization).toHaveBeenCalledWith(3, 3, 5);
    expect(overview.invoices.page).toBe(3);
    expect(overview.invoices.pageSize).toBe(5);
    expect(overview.invoices.total).toBe(23);
    expect(overview.invoices.items[0]).toMatchObject({
      orderNumber: 'DM-ORD-2026-000005',
      finalAmount: 990,
      invoiceId: 8,
    });
  });
});

describe('OrgBillingService.getInvoiceDownloadUrl (BIL-24)', () => {
  it('returns 404 for an invoice outside the caller org', async () => {
    const deps = makeDeps();
    await expect(build(deps).getInvoiceDownloadUrl(7, 99)).rejects.toBeInstanceOf(NotFoundError);
    expect(deps.repo.findInvoiceOwnedByOrganization).toHaveBeenCalledWith(99, 3);
  });

  it('returns the stored URL for an org invoice', async () => {
    const deps = makeDeps();
    deps.repo.findInvoiceOwnedByOrganization.mockResolvedValue({
      invoiceId: 8,
      orderId: 5,
      invoiceNumber: 'DM-INV-2026-000008',
      invoiceUrl: 'https://files.test/inv-8.pdf',
      dueDate: null,
      paidAt: null,
      createdAt: new Date(),
    });
    await expect(build(deps).getInvoiceDownloadUrl(7, 8)).resolves.toBe('https://files.test/inv-8.pdf');
  });

  it('returns 404 when the caller has no organization', async () => {
    const deps = makeDeps();
    deps.repo.getOrgId.mockResolvedValue(null);
    await expect(build(deps).getInvoiceDownloadUrl(7, 8)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('OrgBillingService.resolveManagedOrgId (BIL-04 org scope)', () => {
  it('returns the org only for callers holding the permission and the org admin role', async () => {
    const deps = makeDeps();
    await expect(build(deps).resolveManagedOrgId(7, true)).resolves.toBe(3);
  });

  it('returns null without the org billing permission, without touching the repo', async () => {
    const deps = makeDeps();
    await expect(build(deps).resolveManagedOrgId(7, false)).resolves.toBeNull();
    expect(deps.repo.getOrgId).not.toHaveBeenCalled();
  });

  it('returns null when the caller is a student or professor in the resolved org', async () => {
    const deps = makeDeps();
    deps.repo.getActiveMembershipRole.mockResolvedValue('org_student');
    await expect(build(deps).resolveManagedOrgId(7, true)).resolves.toBeNull();
    deps.repo.getActiveMembershipRole.mockResolvedValue('professor');
    await expect(build(deps).resolveManagedOrgId(7, true)).resolves.toBeNull();
  });

  it('returns null when the caller has no organization', async () => {
    const deps = makeDeps();
    deps.repo.getOrgId.mockResolvedValue(null);
    await expect(build(deps).resolveManagedOrgId(7, true)).resolves.toBeNull();
  });
});
