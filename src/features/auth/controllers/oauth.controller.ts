import type { CookieOptions, Request, Response } from 'express';
import { env } from '../../../app/config/env';
import { HTTP_STATUS } from '../../../shared/constants';
import { logger } from '../../../shared/logger';
import { sendSuccess } from '../../../shared/utils';
import { readCookie } from '../../../shared/utils/auth-cookies';
import type { OAuthIntent, OAuthProvider } from '../dto/auth.dto';
import { consumeOAuthState, saveOAuthState } from '../repositories/oauth-state.repository';
import { oAuthClientChallengeSchema } from '../validators/auth.validator';
import { authService } from '../services/auth.service';
import { OAuthFlowError, oauthService, type OAuthErrorCode } from '../services/oauth.service';

const STATE_COOKIE = 'dm_oauth_state';
const STATE_COOKIE_MAX_AGE_MS = 10 * 60 * 1000;
const DEFAULT_REDIRECT = '/dashboard';

/** Only same-origin relative paths: must start with a single "/" and carry no backslashes or control chars. */
export function sanitizeRedirect(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return DEFAULT_REDIRECT;
  if (!value.startsWith('/') || value.startsWith('//')) return DEFAULT_REDIRECT;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return DEFAULT_REDIRECT;
  return value;
}

function cookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: env.AUTH_COOKIE_SECURE,
    // Lax so the cookie is sent on the top-level GET navigation back from the provider.
    sameSite: 'lax',
    path: `${env.API_PREFIX}/auth/oauth`,
    domain: env.AUTH_COOKIE_DOMAIN || undefined,
  };
}

function completeUrl(params: Record<string, string>): string {
  const base = env.FRONTEND_URL.replace(/\/+$/, '');
  return `${base}/auth/complete?${new URLSearchParams(params).toString()}`;
}

function errorUrl(code: OAuthErrorCode): string {
  return completeUrl({ status: 'error', code });
}

function asProvider(value: unknown): OAuthProvider | null {
  return value === 'google' || value === 'github' ? value : null;
}

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export class OAuthController {
  async start(req: Request, res: Response): Promise<void> {
    const provider = asProvider(req.params.provider);
    if (!provider) {
      res.redirect(302, errorUrl('provider_error'));
      return;
    }

    const intent: OAuthIntent = queryString(req.query.intent) === 'signup' ? 'signup' : 'login';
    const redirect = sanitizeRedirect(queryString(req.query.redirect));

    if (!oauthService.isConfigured(provider)) {
      res.redirect(302, errorUrl('provider_error'));
      return;
    }

    // The browser tab that starts the flow commits to a secret (S256 challenge). Only that tab can
    // later redeem the sign-in ticket, so a ticket cannot be planted in someone else's browser.
    const challenge = oAuthClientChallengeSchema.safeParse(queryString(req.query.challenge));
    if (!challenge.success) {
      res.redirect(302, errorUrl('state_mismatch'));
      return;
    }

    const state = oauthService.generateState();
    const pkce = provider === 'google' ? oauthService.generatePkce() : null;

    await saveOAuthState(state, {
      provider,
      intent,
      redirect,
      verifier: pkce?.verifier,
      clientChallenge: challenge.data,
    });
    res.cookie(STATE_COOKIE, state, { ...cookieOptions(), maxAge: STATE_COOKIE_MAX_AGE_MS });
    res.redirect(302, oauthService.buildAuthorizeUrl(provider, state, pkce?.challenge));
  }

  async callback(req: Request, res: Response): Promise<void> {
    const clear = (): void => {
      const { maxAge: _maxAge, ...opts } = cookieOptions() as CookieOptions & { maxAge?: number };
      res.clearCookie(STATE_COOKIE, opts);
    };

    try {
      const provider = asProvider(req.params.provider);
      const state = queryString(req.query.state);
      const code = queryString(req.query.code);
      const cookieState = readCookie(req, STATE_COOKIE);

      if (!provider || !state || !cookieState || cookieState !== state) {
        // Burn the server-side record if the state is at least well-formed.
        if (state) await consumeOAuthState(state);
        throw new OAuthFlowError('state_mismatch');
      }

      const record = await consumeOAuthState(state);
      if (!record || record.provider !== provider) {
        throw new OAuthFlowError('state_mismatch');
      }

      if (queryString(req.query.error)) {
        throw new OAuthFlowError('access_denied');
      }
      if (!code) {
        throw new OAuthFlowError('provider_error');
      }

      let info;
      try {
        info = await oauthService.getUserInfo(provider, code, record.verifier);
      } catch (err) {
        logger.warn({ provider, err: err instanceof Error ? err.message : 'unknown' }, 'OAuth provider exchange failed');
        throw new OAuthFlowError('provider_error');
      }

      const result = await authService.oauthCallback(info, { redirect: record.redirect, clientChallenge: record.clientChallenge }, {
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });

      clear();
      if (result.kind === 'session') {
        res.redirect(
          302,
          completeUrl({ status: 'success', ticket: result.ticket, redirect: record.redirect }),
        );
        return;
      }
      res.redirect(302, completeUrl({ status: 'pending', ticket: result.ticket }));
    } catch (err) {
      clear();
      if (err instanceof OAuthFlowError) {
        res.redirect(302, errorUrl(err.code));
        return;
      }
      logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'OAuth callback failed');
      res.redirect(302, errorUrl('provider_error'));
    }
  }

  async pending(req: Request, res: Response): Promise<Response> {
    const profile = await authService.getPendingOAuthProfile(req.params.ticket);
    return sendSuccess(res, profile, 'OAuth profile retrieved.', HTTP_STATUS.OK);
  }
}

export const oauthController = new OAuthController();
