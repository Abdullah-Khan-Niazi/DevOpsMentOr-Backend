import { ForbiddenError, NotFoundError } from '../../../shared/errors';
import type { OrgBillingOverviewDto, OrgBillingPlanDto } from '../dto/billing.dto';
import type { BillingRepository, SubscriptionRow } from '../repositories/billing.repository';
import { billingRepository } from '../repositories/billing.repository';
import type { EntitlementService } from './entitlement.service';
import { entitlementService } from './entitlement.service';
import { toOrderDto } from './order.service';

export interface OrgBillingServiceDeps {
  repo: Pick<
    BillingRepository,
    | 'getOrgId'
    | 'getActiveMembershipRole'
    | 'getOrganizationSummary'
    | 'findActiveOrgSubscription'
    | 'listOrdersByOrganization'
    | 'findInvoiceOwnedByOrganization'
    | 'hasActivePaymentMethod'
  >;
  entitlement: Pick<EntitlementService, 'getOrgSeatUsage'>;
}

function defaultDeps(): OrgBillingServiceDeps {
  return { repo: billingRepository, entitlement: entitlementService };
}

const NO_ORG_MESSAGE = 'No organization is associated with your account.';

function toPlanDto(row: SubscriptionRow): OrgBillingPlanDto {
  const cancelAtPeriodEnd = row.cancelledAt !== null || !row.autoRenew;
  return {
    subscriptionId: row.subscriptionId,
    planName: row.planName,
    planType: row.planType,
    status: cancelAtPeriodEnd ? 'canceling' : 'active',
    startDate: row.startDate.toISOString(),
    endDate: row.endDate ? row.endDate.toISOString() : null,
    renewsAt: !cancelAtPeriodEnd && row.endDate ? row.endDate.toISOString() : null,
    cancelAtPeriodEnd,
  };
}

/**
 * BIL-23: organization billing for org admins. The organization is always
 * resolved from the caller's session (memberships first, legacy pointer as
 * fallback); no client-supplied org identifier is ever accepted.
 */
export class OrgBillingService {
  constructor(private readonly deps: OrgBillingServiceDeps = defaultDeps()) {}

  /**
   * The caller's org, where they must act as org admin. `billing:org:manage`
   * is a global permission, so a user who is admin in org A and student in
   * org B must not see B's billing: the per-org membership role decides
   * (same rule as the orgs feature's `requireOrgMembership`). Accounts with
   * no membership row yet rely on the permission check alone.
   */
  private async resolveOrgId(userId: number): Promise<number> {
    const orgId = await this.deps.repo.getOrgId(userId);
    if (orgId === null) {
      throw new NotFoundError(NO_ORG_MESSAGE);
    }
    const role = await this.deps.repo.getActiveMembershipRole(userId, orgId);
    if (role !== null && role !== 'org_admin') {
      throw new ForbiddenError('Only organization admins can manage organization billing.');
    }
    return orgId;
  }

  /**
   * The org whose subscription the caller may act on (e.g. cancel through
   * BIL-04), or null. Requires `billing:org:manage` AND the org admin role in
   * that org, so org students and professors can never touch the org plan.
   */
  async resolveManagedOrgId(userId: number, hasOrgBillingPermission: boolean): Promise<number | null> {
    if (!hasOrgBillingPermission) {
      return null;
    }
    const orgId = await this.deps.repo.getOrgId(userId);
    if (orgId === null) {
      return null;
    }
    const role = await this.deps.repo.getActiveMembershipRole(userId, orgId);
    return role === null || role === 'org_admin' ? orgId : null;
  }

  async getOverview(userId: number, page: number, pageSize: number): Promise<OrgBillingOverviewDto> {
    const orgId = await this.resolveOrgId(userId);
    const organization = await this.deps.repo.getOrganizationSummary(orgId);
    if (!organization) {
      throw new NotFoundError(NO_ORG_MESSAGE);
    }

    const [subscription, orders] = await Promise.all([
      this.deps.repo.findActiveOrgSubscription(orgId),
      this.deps.repo.listOrdersByOrganization(orgId, page, pageSize),
    ]);

    // Members are counted even without a plan; with no plan there are no seats.
    const usage = await this.deps.entitlement.getOrgSeatUsage(orgId, subscription?.planType ?? 'free');
    const limit = subscription ? usage.limit : 0;
    const seats = { limit, used: usage.used, available: Math.max(0, limit - usage.used) };
    const paymentMethodOnFile = subscription
      ? await this.deps.repo.hasActivePaymentMethod(subscription.userId)
      : false;

    return {
      organization: {
        id: organization.organizationId,
        name: organization.name,
        billingEmail: organization.billingEmail,
      },
      plan: subscription ? toPlanDto(subscription) : null,
      seats,
      invoices: { items: orders.rows.map(toOrderDto), total: orders.total, page, pageSize },
      paymentMethodOnFile,
      // BIL-14 resolves the caller's own Stripe-backed subscription, so the
      // portal only manages the org plan for the admin who purchased it.
      portalAvailable:
        subscription !== null &&
        subscription.stripeSubscriptionId !== null &&
        subscription.userId === userId,
    };
  }

  /** Signed invoice URL for an invoice belonging to the caller's org. */
  async getInvoiceDownloadUrl(userId: number, invoiceId: number): Promise<string> {
    const orgId = await this.resolveOrgId(userId);
    const invoice = await this.deps.repo.findInvoiceOwnedByOrganization(invoiceId, orgId);
    if (!invoice) {
      throw new NotFoundError('Invoice not found.');
    }
    if (!invoice.invoiceUrl) {
      throw new NotFoundError('The invoice document is not available yet.');
    }
    return invoice.invoiceUrl;
  }
}

export const orgBillingService = new OrgBillingService();
