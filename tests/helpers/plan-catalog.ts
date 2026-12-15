import type { PlanRow } from '../../src/features/billing/repositories/plan.repository';
import { planService } from '../../src/features/billing/services/plan.service';

const base = {
  description: null,
  premiumLabsAccess: true,
  premiumCoursesAccess: true,
  labExtensionAllowed: true,
  aiMentorAccess: true,
  certificatesIncluded: true,
  downloadableResources: true,
  prioritySupport: false,
  stripePriceIdMonthly: null,
  stripePriceIdAnnual: null,
  isActive: true,
  isPublic: true,
  updatedBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

/** The four tiers the 0007_plans migration seeds, for tests that run the real `planService`. */
export const SEEDED_PLANS: PlanRow[] = [
  {
    ...base,
    planId: 1,
    planType: 'free',
    displayName: 'Free',
    monthlyPriceUsd: '0.00',
    annualPriceUsd: '0.00',
    seatLimit: 0,
    labTtlHours: 2,
    premiumLabsAccess: false,
    premiumCoursesAccess: false,
    labExtensionAllowed: false,
    certificatesIncluded: false,
    downloadableResources: false,
    sortOrder: 0,
  },
  {
    ...base,
    planId: 2,
    planType: 'premium',
    displayName: 'DevOps Mentor Premium',
    monthlyPriceUsd: '19.00',
    annualPriceUsd: '190.00',
    seatLimit: 10,
    labTtlHours: 4,
    sortOrder: 1,
  },
  {
    ...base,
    planId: 3,
    planType: 'student',
    displayName: 'Student',
    monthlyPriceUsd: '9.00',
    annualPriceUsd: '90.00',
    seatLimit: 50,
    labTtlHours: 4,
    sortOrder: 2,
  },
  {
    ...base,
    planId: 4,
    planType: 'enterprise',
    displayName: 'Enterprise',
    monthlyPriceUsd: '99.00',
    annualPriceUsd: '990.00',
    seatLimit: 100,
    labTtlHours: 8,
    prioritySupport: true,
    sortOrder: 3,
  },
];

export function loadSeededPlans(): void {
  planService.load(SEEDED_PLANS);
}
