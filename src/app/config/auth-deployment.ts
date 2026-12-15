/**
 * Startup self-check for the settings that decide whether sign in survives a page reload.
 * Sessions rest on an httpOnly refresh cookie plus a CSRF double-submit header; when the SPA and the API
 * live on different sites a wrong value here makes login look fine and every later refresh fail
 * (OAuth sign in, creating an organization, any role change). Messages name the setting, never a secret.
 */
export interface AuthDeploymentSettings {
  NODE_ENV: string;
  FRONTEND_URL: string;
  PUBLIC_API_URL: string;
  CORS_ORIGIN: string;
  AUTH_COOKIE_SAME_SITE: 'strict' | 'lax' | 'none';
  AUTH_COOKIE_SECURE: boolean;
  AUTH_COOKIE_DOMAIN: string;
}

export interface AuthDeploymentFinding {
  level: 'info' | 'warn';
  check: string;
  message: string;
}

function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function describeAuthDeployment(env: AuthDeploymentSettings): AuthDeploymentFinding[] {
  const findings: AuthDeploymentFinding[] = [];
  const frontend = originOf(env.FRONTEND_URL);
  const api = originOf(env.PUBLIC_API_URL);
  const crossOrigin = frontend !== null && api !== null && frontend !== api;
  const production = env.NODE_ENV === 'production';

  findings.push({
    level: 'info',
    check: 'summary',
    message:
      `Auth cookies: SameSite=${env.AUTH_COOKIE_SAME_SITE}, Secure=${String(env.AUTH_COOKIE_SECURE)}, ` +
      `Domain=${env.AUTH_COOKIE_DOMAIN || '(host only)'}; SPA ${crossOrigin ? 'is on a different origin than' : 'shares the origin of'} the API.`,
  });

  if (crossOrigin && env.AUTH_COOKIE_SAME_SITE !== 'none') {
    findings.push({
      level: 'warn',
      check: 'same_site',
      message:
        'FRONTEND_URL and PUBLIC_API_URL are different origins but cookies are SameSite=' +
        `${env.AUTH_COOKIE_SAME_SITE}: the browser will not send the refresh cookie, so sessions end at the first refresh. ` +
        'Use AUTH_COOKIE_SAME_SITE=auto (or none) with HTTPS on both sides.',
    });
  }
  if (
    frontend &&
    !env.CORS_ORIGIN.split(',')
      .map((v) => v.trim().replace(/\/+$/, ''))
      .includes(frontend)
  ) {
    findings.push({
      level: 'warn',
      check: 'cors_origin',
      message: `CORS_ORIGIN does not list the FRONTEND_URL origin (${frontend}); refresh and logout are rejected by the CSRF origin check.`,
    });
  }
  if (
    env.AUTH_COOKIE_DOMAIN &&
    api &&
    !new URL(api).hostname.endsWith(env.AUTH_COOKIE_DOMAIN.replace(/^\./, ''))
  ) {
    findings.push({
      level: 'warn',
      check: 'cookie_domain',
      message:
        'AUTH_COOKIE_DOMAIN is not a parent of the API host, so browsers drop the auth cookies. Leave it empty unless sharing a parent domain.',
    });
  }
  if (production && api && /^(localhost|127\.0\.0\.1)$/.test(new URL(api).hostname)) {
    findings.push({
      level: 'warn',
      check: 'public_api_url',
      message:
        'PUBLIC_API_URL points at localhost in production: the OAuth redirect URI is built from it and cookies resolve for the wrong site.',
    });
  }
  if (production && frontend && /^(localhost|127\.0\.0\.1)$/.test(new URL(frontend).hostname)) {
    findings.push({
      level: 'warn',
      check: 'frontend_url',
      message:
        'FRONTEND_URL points at localhost in production: OAuth returns users to the wrong place.',
    });
  }
  return findings;
}
