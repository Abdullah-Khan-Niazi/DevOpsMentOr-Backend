import { describe, expect, it } from 'vitest';
import {
  describeAuthDeployment,
  type AuthDeploymentSettings,
} from '../../../src/app/config/auth-deployment';

const base: AuthDeploymentSettings = {
  NODE_ENV: 'production',
  FRONTEND_URL: 'https://app.example.com',
  PUBLIC_API_URL: 'https://api.example.onrender.com',
  CORS_ORIGIN: 'https://app.example.com',
  AUTH_COOKIE_SAME_SITE: 'none',
  AUTH_COOKIE_SECURE: true,
  AUTH_COOKIE_DOMAIN: '',
};
const warnings = (env: AuthDeploymentSettings) =>
  describeAuthDeployment(env)
    .filter((f) => f.level === 'warn')
    .map((f) => f.check);

describe('describeAuthDeployment', () => {
  it('a correct cross-site deployment has no warnings', () => {
    expect(warnings(base)).toEqual([]);
  });
  it('flags strict cookies between different origins', () => {
    expect(warnings({ ...base, AUTH_COOKIE_SAME_SITE: 'strict' })).toContain('same_site');
  });
  it('flags a CORS list that misses the frontend origin (trailing slash tolerated)', () => {
    expect(warnings({ ...base, CORS_ORIGIN: 'https://other.example.com' })).toContain(
      'cors_origin',
    );
    expect(warnings({ ...base, CORS_ORIGIN: 'https://app.example.com/' })).not.toContain(
      'cors_origin',
    );
  });
  it('flags a cookie domain that is not a parent of the API host', () => {
    expect(warnings({ ...base, AUTH_COOKIE_DOMAIN: '.vercel.app' })).toContain('cookie_domain');
  });
  it('flags localhost URLs in production', () => {
    const found = warnings({
      ...base,
      PUBLIC_API_URL: 'http://localhost:3001',
      FRONTEND_URL: 'http://localhost:5173',
    });
    expect(found).toEqual(expect.arrayContaining(['public_api_url', 'frontend_url']));
  });
  it('never puts a URL credential or token in a message', () => {
    for (const f of describeAuthDeployment({ ...base, AUTH_COOKIE_SAME_SITE: 'strict' })) {
      expect(f.message).not.toMatch(/token|secret|password/i);
    }
  });
});
