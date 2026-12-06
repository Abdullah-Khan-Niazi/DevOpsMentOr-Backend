import { sql } from 'drizzle-orm';
import { db } from '../../../app/database';

/**
 * Aggregate revenue reads over `orders` / `subscriptions` for the
 * observability dashboard. Time bucketing uses `UNIX_TIMESTAMP` so results
 * are UTC regardless of the MySQL session time zone (the dev server runs on
 * SYSTEM = PKT), matching the UTC buckets of the Redis metrics.
 */

export interface PaidHourRow {
  /** Epoch hour (`floor(unix_seconds / 3600)`). */
  hour: number;
  currency: string;
  amount: number;
}

export interface ActiveSubscriptionRow {
  subscriptionId: number;
  planType: string;
  startSec: number | null;
  endSec: number | null;
  /** final_amount of the latest paid order for the subscription, if any. */
  lastPaidAmount: number | null;
}

export interface IRevenueRepository {
  hasAnyBillingData(): Promise<boolean>;
  mostCommonCurrency(): Promise<string | null>;
  paidByHour(fromSec: number, toSec: number): Promise<PaidHourRow[]>;
  countOrdersByStatus(fromSec: number, toSec: number): Promise<{ failed: number; refunded: number }>;
  listActivePaidSubscriptions(): Promise<ActiveSubscriptionRow[]>;
  countNewSubscriptions(fromSec: number, toSec: number): Promise<number>;
  countChurnedSubscriptions(fromSec: number, toSec: number): Promise<number>;
}

type Row = Record<string, unknown>;

async function rows(query: ReturnType<typeof sql>): Promise<Row[]> {
  const result = await db.execute(query);
  return (result[0] as unknown as Row[]) ?? [];
}

const toNum = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const toNullableNum = (v: unknown): number | null => (v === null || v === undefined ? null : toNum(v));

export class RevenueRepository implements IRevenueRepository {
  async hasAnyBillingData(): Promise<boolean> {
    const [row] = await rows(sql`
      SELECT EXISTS(SELECT 1 FROM orders) AS has_orders,
             EXISTS(SELECT 1 FROM subscriptions WHERE plan_type <> 'free') AS has_subs
    `);
    return toNum(row?.has_orders) > 0 || toNum(row?.has_subs) > 0;
  }

  async mostCommonCurrency(): Promise<string | null> {
    const [row] = await rows(sql`
      SELECT currency, COUNT(*) AS n FROM orders GROUP BY currency ORDER BY n DESC LIMIT 1
    `);
    return typeof row?.currency === 'string' && row.currency.length > 0 ? row.currency : null;
  }

  async paidByHour(fromSec: number, toSec: number): Promise<PaidHourRow[]> {
    const result = await rows(sql`
      SELECT FLOOR(UNIX_TIMESTAMP(paid_at) / 3600) AS hour_bucket,
             currency,
             SUM(final_amount) AS amount
      FROM orders
      WHERE status = 'paid'
        AND paid_at IS NOT NULL
        AND paid_at >= FROM_UNIXTIME(${fromSec})
        AND paid_at < FROM_UNIXTIME(${toSec})
      GROUP BY hour_bucket, currency
    `);
    return result.map((r) => ({
      hour: toNum(r.hour_bucket),
      currency: String(r.currency ?? 'USD'),
      amount: toNum(r.amount),
    }));
  }

  async countOrdersByStatus(fromSec: number, toSec: number): Promise<{ failed: number; refunded: number }> {
    const result = await rows(sql`
      SELECT status, COUNT(*) AS n
      FROM orders
      WHERE status IN ('failed', 'refunded')
        AND created_at >= FROM_UNIXTIME(${fromSec})
        AND created_at < FROM_UNIXTIME(${toSec})
      GROUP BY status
    `);
    const out = { failed: 0, refunded: 0 };
    for (const r of result) {
      if (r.status === 'failed') out.failed = toNum(r.n);
      if (r.status === 'refunded') out.refunded = toNum(r.n);
    }
    return out;
  }

  async listActivePaidSubscriptions(): Promise<ActiveSubscriptionRow[]> {
    const result = await rows(sql`
      SELECT s.subscription_id,
             s.plan_type,
             UNIX_TIMESTAMP(s.start_date) AS start_sec,
             UNIX_TIMESTAMP(s.end_date) AS end_sec,
             (SELECT o.final_amount FROM orders o
               WHERE o.subscription_id = s.subscription_id AND o.status = 'paid'
               ORDER BY o.paid_at DESC LIMIT 1) AS last_paid
      FROM subscriptions s
      WHERE s.is_active = 1
        AND (s.end_date IS NULL OR s.end_date > NOW())
        AND s.plan_type <> 'free'
    `);
    return result.map((r) => ({
      subscriptionId: toNum(r.subscription_id),
      planType: String(r.plan_type),
      startSec: toNullableNum(r.start_sec),
      endSec: toNullableNum(r.end_sec),
      lastPaidAmount: toNullableNum(r.last_paid),
    }));
  }

  async countNewSubscriptions(fromSec: number, toSec: number): Promise<number> {
    const [row] = await rows(sql`
      SELECT COUNT(*) AS n FROM subscriptions
      WHERE plan_type <> 'free'
        AND start_date >= FROM_UNIXTIME(${fromSec})
        AND start_date < FROM_UNIXTIME(${toSec})
    `);
    return toNum(row?.n);
  }

  async countChurnedSubscriptions(fromSec: number, toSec: number): Promise<number> {
    const [row] = await rows(sql`
      SELECT COUNT(*) AS n FROM subscriptions
      WHERE plan_type <> 'free'
        AND (
          (cancelled_at >= FROM_UNIXTIME(${fromSec}) AND cancelled_at < FROM_UNIXTIME(${toSec}))
          OR (
            cancelled_at IS NULL AND is_active = 0
            AND end_date >= FROM_UNIXTIME(${fromSec}) AND end_date < FROM_UNIXTIME(${toSec})
          )
        )
    `);
    return toNum(row?.n);
  }
}

export const revenueRepository = new RevenueRepository();
