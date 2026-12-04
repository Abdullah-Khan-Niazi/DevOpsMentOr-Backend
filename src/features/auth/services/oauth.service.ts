import crypto from 'node:crypto';
import https from 'https';
import { env } from '../../../app/config/env';
import { BadRequestError } from '../../../shared/errors';
import type { OAuthProvider, OAuthUserInfo } from '../dto/auth.dto';

interface TokenResponse {
  access_token: string;
  token_type: string;
  scope?: string;
}

interface GoogleUser {
  id: string;
  email: string;
  verified_email: boolean;
  name?: string;
  picture?: string;
}

interface GitHubUser {
  id: number;
  login: string;
  email: string | null;
  name: string | null;
  avatar_url: string;
}

interface GitHubEmail {
  email: string;
  primary: boolean;
  verified: boolean;
}

/** Error body shapes the providers return (`error` is a string for GitHub/token endpoints, an object for Google). */
interface ProviderErrorBody {
  error_description?: string;
  error?: string | { message?: string };
  message?: string;
}

interface HttpResponse {
  status: number;
  data: ProviderErrorBody | unknown;
}

/** Reads the provider error body defensively: the response may be any JSON value or raw text. */
function errorBody(data: unknown): ProviderErrorBody {
  return typeof data === 'object' && data !== null ? (data as ProviderErrorBody) : {};
}

/**
 * HTTPS helper that enforces IPv4 family to prevent undici/Node 24 connect
 * timeouts on environments where DNS advertises unreachable IPv6 routes.
 */
function requestJson(
  url: string,
  options: { method: 'GET' | 'POST'; body?: string; headers?: Record<string, string> },
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const headers = { ...options.headers };
    if (options.body) {
      headers['Content-Length'] = String(Buffer.byteLength(options.body));
    }

    const req = https.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method,
        family: 4,
        headers,
        timeout: 10_000,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let data: unknown = raw;
          try {
            data = JSON.parse(raw);
          } catch {
            // Keep raw text if not valid JSON
          }
          resolve({ status: res.statusCode || 200, data });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      reject(new BadRequestError(`Request to ${parsedUrl.hostname} timed out.`));
    });

    req.on('error', (err) => {
      reject(new BadRequestError(`Network error connecting to ${parsedUrl.hostname}: ${err.message}`));
    });

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

export type OAuthErrorCode =
  | 'access_denied'
  | 'state_mismatch'
  | 'email_unverified'
  | 'account_conflict'
  | 'provider_error';

/** Thrown inside the callback flow; mapped to `/auth/complete?status=error&code=...`. */
export class OAuthFlowError extends Error {
  constructor(public readonly code: OAuthErrorCode) {
    super(code);
    this.name = 'OAuthFlowError';
  }
}

export class OAuthService {
  private async exchangeCode(
    provider: OAuthProvider,
    code: string,
    redirectUri: string,
    codeVerifier?: string,
  ): Promise<string> {
    const configs: Record<
      OAuthProvider,
      { tokenUrl: string; clientId: string; clientSecret: string }
    > = {
      google: {
        tokenUrl: 'https://oauth2.googleapis.com/token',
        clientId: env.GOOGLE_CLIENT_ID ?? '',
        clientSecret: env.GOOGLE_CLIENT_SECRET ?? '',
      },
      github: {
        tokenUrl: 'https://github.com/login/oauth/access_token',
        clientId: env.GITHUB_CLIENT_ID ?? '',
        clientSecret: env.GITHUB_CLIENT_SECRET ?? '',
      },
    };

    const config = configs[provider];
    if (!config.clientId || !config.clientSecret) {
      throw new BadRequestError(`${provider} OAuth is not configured.`);
    }

    const params = new URLSearchParams({
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    if (codeVerifier) {
      params.set('code_verifier', codeVerifier);
    }

    const response = await requestJson(config.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: params.toString(),
    });

    if (response.status < 200 || response.status >= 300) {
      const errorMsg =
        errorBody(response.data).error_description ||
        (typeof errorBody(response.data).error === 'string' ? (errorBody(response.data).error as string) : '') ||
        errorBody(response.data).message ||
        `Failed to exchange code with ${provider}.`;
      throw new BadRequestError(`OAuth error from ${provider}: ${errorMsg}`);
    }

    const data = response.data as TokenResponse & { error?: string };
    if (data.error) {
      throw new BadRequestError(`OAuth error from ${provider}: ${data.error}`);
    }

    return data.access_token;
  }

  private async getGoogleUser(accessToken: string): Promise<OAuthUserInfo> {
    const response = await requestJson('https://www.googleapis.com/oauth2/v2/userinfo', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });

    if (response.status !== 200) {
      const errorMsg =
        (typeof errorBody(response.data).error === 'object'
          ? (errorBody(response.data).error as { message?: string }).message
          : undefined) ||
        errorBody(response.data).message ||
        'Failed to fetch Google user info.';
      throw new BadRequestError(errorMsg);
    }

    const user = response.data as GoogleUser;

    return {
      provider: 'google',
      providerId: user.id,
      email: user.email,
      name: user.name || user.email.split('@')[0],
      avatarUrl: user.picture,
      emailVerified: user.verified_email === true,
    };
  }

  private async getGitHubUser(accessToken: string): Promise<OAuthUserInfo> {
    const response = await requestJson('https://api.github.com/user', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'DevOps-Mentor-App',
      },
    });

    if (response.status !== 200) {
      throw new BadRequestError('Failed to fetch GitHub user info.');
    }

    const user = response.data as GitHubUser;
    let primaryEmail = user.email;

    if (!primaryEmail) {
      const emailResponse = await requestJson('https://api.github.com/user/emails', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'DevOps-Mentor-App',
        },
      });

      if (emailResponse.status === 200 && Array.isArray(emailResponse.data)) {
        const emails = emailResponse.data as GitHubEmail[];
        const primary =
          emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified);
        if (primary) {
          primaryEmail = primary.email;
        }
      }
    }

    if (!primaryEmail) {
      throw new BadRequestError(
        'Unable to retrieve a verified email from your GitHub account. Please ensure your email is public or verified.',
      );
    }

    return {
      provider: 'github',
      providerId: String(user.id),
      email: primaryEmail,
      name: user.name ?? user.login,
      avatarUrl: user.avatar_url,
      // Only verified addresses are ever accepted from GitHub (public profile or /user/emails).
      emailVerified: true,
    };
  }

  /** Callback URL registered with the providers; always built server-side from config. */
  redirectUri(provider: OAuthProvider): string {
    const base = env.PUBLIC_API_URL.replace(/\/+$/, '');
    return `${base}${env.API_PREFIX}/auth/oauth/${provider}/callback`;
  }

  isConfigured(provider: OAuthProvider): boolean {
    return provider === 'google'
      ? Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
      : Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);
  }

  /** Random URL-safe value used for OAuth `state`. */
  generateState(): string {
    return crypto.randomBytes(32).toString('base64url');
  }

  /** PKCE (RFC 7636) S256 verifier/challenge pair. */
  generatePkce(): { verifier: string; challenge: string } {
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
  }

  buildAuthorizeUrl(provider: OAuthProvider, state: string, codeChallenge?: string): string {
    if (!this.isConfigured(provider)) {
      throw new BadRequestError(`${provider} OAuth is not configured.`);
    }
    const redirectUri = this.redirectUri(provider);

    if (provider === 'google') {
      const params = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID ?? '',
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        prompt: 'select_account',
      });
      if (codeChallenge) {
        params.set('code_challenge', codeChallenge);
        params.set('code_challenge_method', 'S256');
      }
      return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    }

    const params = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID ?? '',
      redirect_uri: redirectUri,
      scope: 'read:user user:email',
      state,
    });
    return `https://github.com/login/oauth/authorize?${params.toString()}`;
  }

  /** Exchanges the code server-side and fetches the provider profile. The access token never leaves this call. */
  async getUserInfo(provider: OAuthProvider, code: string, codeVerifier?: string): Promise<OAuthUserInfo> {
    const accessToken = await this.exchangeCode(provider, code, this.redirectUri(provider), codeVerifier);

    switch (provider) {
      case 'google':
        return this.getGoogleUser(accessToken);
      case 'github':
        return this.getGitHubUser(accessToken);
    }
  }
}

export const oauthService = new OAuthService();
