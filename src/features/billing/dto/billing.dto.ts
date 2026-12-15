/**
 * F9 §05 response DTOs and shared domain types. All dates are ISO strings
 * unless noted. Mirrors the contract §05 domain model and §07 endpoint
 * response shapes.
 */

export type PlanType = 'free' | 'premium' | 'enterprise' | 'student';
export type BillingCycle = 'monthly' | 'annual';
export type OrderStatus = 'pending' | 'paid' | 'failed' | 'refunded' | 'cancelled';
export type PaymentMethodType = 'credit_card' | 'paypal' | 'enterprise_invoice';
export type DiscountType = 'percentage' | 'fixed_amount';

/** Request actor derived from the authenticated session (F2 §04). */
export interface BillingActor {
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
}

/** Plan tier feature matrix (configured in the `plans` table; §05 PlanTier interface). */
export interface PlanTierDto {
  planType: PlanType;
  displayName: string;
  /** Short marketing line shown on the pricing page. */
  description?: string | null;
  monthlyPriceUsd: number;
  annualPriceUsd: number;
  /** Org seat allowance (0 for tiers that are not org plans). */
  seatLimit?: number;
  /** False when an admin switched the tier off: existing subscribers keep it, new checkouts are refused. */
  available?: boolean;
  features: {
    premiumLabsAccess: boolean;
    premiumCoursesAccess: boolean;
    labTtlHours: number;
    labExtensionAllowed: boolean;
    aiMentorAccess: boolean;
    certificatesIncluded: boolean;
    downloadableResources: boolean;
    prioritySupport: boolean;
  };
}

/** Admin view of one plan row (never served to the public catalog: it carries the Stripe price ids). */
export interface AdminPlanDto extends PlanTierDto {
  planId: number;
  description: string | null;
  seatLimit: number;
  isActive: boolean;
  isPublic: boolean;
  sortOrder: number;
  stripePriceIdMonthly: string | null;
  stripePriceIdAnnual: string | null;
  /** Subscriptions currently active on this tier (changing the price does not touch them). */
  activeSubscriptions: number;
  updatedBy: number | null;
  updatedAt: string;
}

/** BIL-01 catalog item. */
export interface PlanCatalogDto {
  plans: PlanTierDto[];
  currency: string;
}

export interface SubscriptionDto {
  subscriptionId: number;
  userId: number;
  organizationId: number | null;
  planName: string;
  planType: PlanType;
  stripeSubscriptionId: string | null;
  startDate: string;
  endDate: string | null;
  autoRenew: boolean;
  isActive: boolean;
  cancelledAt: string | null;
  createdAt: string;
}

export interface PaymentMethodDto {
  paymentMethodId: number;
  methodType: PaymentMethodType;
  last4Digits: string | null;
  cardBrand: string | null;
  stripePaymentMethodId: string | null;
  paypalEmail: string | null;
  isDefault: boolean;
  isActive: boolean;
  createdAt: string;
}

export interface OrderDto {
  orderId: number;
  userId: number;
  subscriptionId: number | null;
  orderNumber: string;
  totalAmount: number;
  discountAmount: number;
  taxAmount: number;
  finalAmount: number;
  currency: string;
  status: OrderStatus;
  paymentMethodId: number | null;
  stripePaymentIntentId: string | null;
  paidAt: string | null;
  createdAt: string;
  /** Present once the invoice exists (paid orders); drives SCR-F9-04. */
  invoiceId: number | null;
  invoiceNumber: string | null;
}

export interface InvoiceDto {
  invoiceId: number;
  orderId: number;
  invoiceNumber: string;
  invoiceUrl: string | null;
  dueDate: string | null;
  paidAt: string | null;
  createdAt: string;
}

export interface CouponDto {
  couponId: number;
  code: string;
  description: string | null;
  discountType: DiscountType;
  discountValue: number;
  maxUses: number;
  usedCount: number;
  expiresAt: string;
  isActive: boolean;
  createdAt: string;
}

/** BIL-05 coupon validation preview. */
export interface CouponValidationDto {
  couponId: number;
  discountType: DiscountType;
  discountValue: number;
  originalPrice: number;
  discountAmount: number;
  finalPrice: number;
  expiresAt: string;
}

/** BIL-02 subscription creation response. */
export interface CreateSubscriptionResultDto {
  subscriptionId: number;
  orderId: number;
  orderNumber: string;
  finalAmount: number;
  currency: string;
  clientSecret: string | null;
  status: 'pending' | 'paid';
}

/** BIL-04 cancellation response. */
export interface CancelSubscriptionDto {
  subscriptionId: number;
  cancelledAt: string;
  endDate: string | null;
  isActive: boolean;
}

/** BIL-14 Stripe Customer Portal session. */
export interface PortalSessionDto {
  url: string;
}

/** BIL-12 invoice download response. */
export interface InvoiceDownloadDto {
  signedUrl: string;
}

/** SubscriptionChangedEvent consumed by F8 notification dispatch (§02). */
export interface SubscriptionChangedEvent {
  userId: number;
  organizationId: number | null;
  eventType: 'subscribed' | 'cancelled' | 'renewed' | 'payment_failed' | 'expired';
  planType: PlanType;
  effectiveDate: Date;
}

/** Entitlement gate result consumed by F5 and F6 (§02). */
export interface EntitlementResult {
  allowed: boolean;
  reason:
    | 'active_subscription'
    | 'free_content'
    | 'no_subscription'
    | 'plan_insufficient'
    | 'org_seat_exceeded';
  planType: PlanType | null;
}

/** Active subscription summary consumed by F8 analytics (§02). */
export interface ActiveSubscriptionSummary {
  total: number;
  byPlan: Record<PlanType, number>;
}

/** BIL-22 admin billing overview. */
export interface BillingOverviewDto {
  activeSubscriptions: number;
  byPlan: Record<PlanType, number>;
  monthlyRevenue: number;
  couponRedemptionsThisMonth: number;
  openRefundFlags: number;
  activeCoupons: number;
}

/** Admin subscription list row (BIL-15). */
export interface AdminSubscriptionRowDto {
  subscriptionId: number;
  userId: number;
  userEmail: string;
  userFullName: string | null;
  organizationId: number | null;
  organizationName: string | null;
  planName: string;
  planType: PlanType;
  autoRenew: boolean;
  isActive: boolean;
  startDate: string;
  endDate: string | null;
  cancelledAt: string | null;
  createdAt: string;
}

/** Admin order list row (BIL-17). */
export interface AdminOrderRowDto {
  orderId: number;
  userId: number;
  userEmail: string;
  userFullName: string | null;
  orderNumber: string;
  totalAmount: number;
  discountAmount: number;
  taxAmount: number;
  finalAmount: number;
  currency: string;
  status: OrderStatus;
  subscriptionId: number | null;
  paidAt: string | null;
  createdAt: string;
}
/** Org subscription state as shown to org admins (BIL-23). */
export interface OrgBillingPlanDto {
  subscriptionId: number;
  planName: string;
  planType: PlanType;
  /** `canceling`: cancelled or not auto-renewing, access runs until `endDate`. */
  status: 'active' | 'canceling';
  startDate: string;
  endDate: string | null;
  /** Next renewal date; null when the plan will not renew. */
  renewsAt: string | null;
  cancelAtPeriodEnd: boolean;
}

/** BIL-23: GET /billing/org/overview, scoped to the caller's organization. */
export interface OrgBillingOverviewDto {
  organization: { id: number; name: string; billingEmail: string | null };
  plan: OrgBillingPlanDto | null;
  seats: { limit: number; used: number; available: number };
  invoices: { items: OrderDto[]; total: number; page: number; pageSize: number };
  /** The org subscription's purchaser has an active stored payment method. */
  paymentMethodOnFile: boolean;
  /** The Stripe Customer Portal (BIL-14) can manage this org plan for the caller. */
  portalAvailable: boolean;
}

/** Organization affiliation attached to BIL-03 for org members. */
export interface CurrentSubscriptionOrganizationDto {
  id: number;
  name: string;
}
