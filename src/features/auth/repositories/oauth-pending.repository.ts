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

const SESSION_PREFIX = 'oauth_session:';
const SESSION_TTL_SECONDS = 60;

/** An identity the provider confirmed and we matched to an active account, waiting to become a session. */
export interface OAuthSessionTicket {
  userId: number;
  provider: OAuthProvider;
  /** S256 challenge of the secret held by the browser tab that started the flow. */
  challenge: string;
  redirect?: string;
}

/**
 * Parks a matched account behind a 60 second, single-use ticket. No token exists yet: the session is
 * created only when the starting tab redeems the ticket with the matching verifier.
 */
export async function createOAuthSessionTicket(record: OAuthSessionTicket): Promise<string> {
  const token = randomBytes(24).toString('hex');
  await redisClient.set(`${SESSION_PREFIX}${token}`, JSON.stringify(record), 'EX', SESSION_TTL_SECONDS);
  return token;
}

/** Atomic read-and-delete (GETDEL): a ticket can be redeemed once, even under concurrent requests. */
export async function consumeOAuthSessionTicket(token: string): Promise<OAuthSessionTicket | null> {
  const raw = await redisClient.getdel(`${SESSION_PREFIX}${token}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as OAuthSessionTicket;
  } catch {
    return null;
  }
}
