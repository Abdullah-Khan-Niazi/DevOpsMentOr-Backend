import { count, desc, eq } from 'drizzle-orm';
import { db, loginHistory } from '../../../app/database';

export interface LoginHistoryRow {
  loginId: number;
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
  loginType: 'email' | 'google' | 'github';
  isSuccessful: boolean;
  failureReason: string | null;
  createdAt: Date;
}

export interface ILoginHistoryRepository {
  create(data: {
    userId: number;
    ipAddress?: string;
    userAgent?: string;
    loginType: 'email' | 'google' | 'github';
    isSuccessful: boolean;
    failureReason?: string;
  }): Promise<void>;
  listByUser(userId: number): Promise<LoginHistoryRow[]>;
  listByUserPage(
    userId: number,
    limit: number,
    offset: number,
  ): Promise<{ rows: LoginHistoryRow[]; total: number }>;
}

export class LoginHistoryRepository implements ILoginHistoryRepository {
  async create(data: {
    userId: number;
    ipAddress?: string;
    userAgent?: string;
    loginType: 'email' | 'google' | 'github';
    isSuccessful: boolean;
    failureReason?: string;
  }): Promise<void> {
    await db.insert(loginHistory).values({
      userId: data.userId,
      ipAddress: data.ipAddress ?? null,
      userAgent: data.userAgent ?? null,
      loginType: data.loginType,
      isSuccessful: data.isSuccessful,
      failureReason: data.failureReason ?? null,
    });
  }

  async listByUser(userId: number): Promise<LoginHistoryRow[]> {
    const rows = await db
      .select()
      .from(loginHistory)
      .where(eq(loginHistory.userId, userId))
      .orderBy(desc(loginHistory.createdAt))
      .limit(50);

    return rows;
  }

  async listByUserPage(
    userId: number,
    limit: number,
    offset: number,
  ): Promise<{ rows: LoginHistoryRow[]; total: number }> {
    const where = eq(loginHistory.userId, userId);
    const [rows, totals] = await Promise.all([
      db
        .select()
        .from(loginHistory)
        .where(where)
        .orderBy(desc(loginHistory.createdAt), desc(loginHistory.loginId))
        .limit(limit)
        .offset(offset),
      db.select({ value: count() }).from(loginHistory).where(where),
    ]);
    return { rows, total: Number(totals[0]?.value ?? 0) };
  }
}

export const loginHistoryRepository = new LoginHistoryRepository();
