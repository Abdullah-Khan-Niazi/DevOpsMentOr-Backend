import { randomBytes } from 'crypto';
import { redisClient } from '../../../app/cache/redis';
import type { OAuthProvider } from '../dto/auth.dto';

const PENDING_PREFIX = 'oauth_pending:';
const PENDING_TTL_SECONDS = 10 * 60;

export interface PendingOAuth {
  email: string;
  name: string;
  provider: OAuthProvider;
  providerId: string;
  avatarUrl?: string | null;
  /** Relative path to land on once onboarding finishes. */
  redirect?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Stores the verified OAuth identity between the provider redirect and the
 * moment the user finishes choosing their account type. Single-use and TTL
 * bound so a leaked token cannot be reused to mint an account.
 */
export async function createPendingOAuth(profile: PendingOAuth): Promise<string> {
  const token = randomBytes(24).toString('hex');

  await redisClient.set(`${PENDING_PREFIX}${token}`, JSON.stringify(profile), 'EX', PENDING_TTL_SECONDS);

  return token;
}

/**
 * Atomically reads and deletes the pending record (GETDEL), so a token can be
 * redeemed exactly once even under concurrent requests. Returns null when the
 * token is unknown, expired or already used.
 */
export async function consumePendingOAuth(token: string): Promise<PendingOAuth | null> {
  const raw = await redisClient.getdel(`${PENDING_PREFIX}${token}`);

  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw) as PendingOAuth;
  } catch {
    return null;
  }
}

/** Reads the pending profile without consuming it (completion form prefill). */
export async function peekPendingOAuth(token: string): Promise<PendingOAuth | null> {
  const raw = await redisClient.get(`${PENDING_PREFIX}${token}`);

  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw) as PendingOAuth;
  } catch {
    return null;
  }
}
