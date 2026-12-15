import { redisClient } from '../../../app/cache/redis';
import type { OAuthIntent, OAuthProvider } from '../dto/auth.dto';

const STATE_PREFIX = 'oauth_state:';
const STATE_TTL_SECONDS = 10 * 60;

export interface OAuthStateRecord {
  provider: OAuthProvider;
  intent: OAuthIntent;
  /** Sanitised relative path to land on after sign-in. */
  redirect: string;
  /** PKCE verifier (Google only). */
  verifier?: string;
  /** S256 challenge of a secret held by the browser tab that started the flow. */
  clientChallenge?: string;
}

/** Stores the in-flight authorization request keyed by `state` (10 minute TTL). */
export async function saveOAuthState(state: string, record: OAuthStateRecord): Promise<void> {
  await redisClient.set(`${STATE_PREFIX}${state}`, JSON.stringify(record), 'EX', STATE_TTL_SECONDS);
}

/** Reads and deletes the record atomically so a `state` can be redeemed once. */
export async function consumeOAuthState(state: string): Promise<OAuthStateRecord | null> {
  const raw = await redisClient.getdel(`${STATE_PREFIX}${state}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as OAuthStateRecord;
  } catch {
    return null;
  }
}
