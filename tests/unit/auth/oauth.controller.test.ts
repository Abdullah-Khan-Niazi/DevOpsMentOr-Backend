import { describe, expect, it } from 'vitest';
import { sanitizeRedirect } from '../../../src/features/auth/controllers/oauth.controller';

describe('sanitizeRedirect', () => {
  it('keeps safe relative paths', () => {
    expect(sanitizeRedirect('/labs/1?x=2')).toBe('/labs/1?x=2');
  });
  it.each(['//evil.com', 'https://evil.com', 'evil', '', '/\\evil', undefined, '/a\nb'])('falls back for %s', (v) => {
    expect(sanitizeRedirect(v)).toBe('/dashboard');
  });
});
