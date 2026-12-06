import { describe, expect, it } from 'vitest';
import {
  normalizePagePath,
  routeTemplate,
  sqlFingerprint,
} from '../../../src/shared/observability/fingerprint';

describe('normalizePagePath', () => {
  it('strips query string and hash', () => {
    expect(normalizePagePath('/courses?tab=1#top')).toBe('/courses');
  });

  it('replaces numeric ids, UUIDs and emails with :id', () => {
    expect(normalizePagePath('/courses/42/lessons/7')).toBe('/courses/:id/lessons/:id');
    expect(normalizePagePath('/labs/550e8400-e29b-41d4-a716-446655440000/run')).toBe('/labs/:id/run');
    expect(normalizePagePath('/users/John.Doe@Example.com/profile')).toBe('/users/:id/profile');
    expect(normalizePagePath('/users/john.doe%40example.com')).toBe('/users/:id');
  });

  it('replaces long opaque tokens but keeps human slugs', () => {
    expect(normalizePagePath('/reset-password/eyJhbGciOiJIUzI1NiJ9abcdef123456')).toBe(
      '/reset-password/:id',
    );
    expect(normalizePagePath('/invite/3f9a1c7e5b2d4a6c8e0f1a3b5c7d9e1f')).toBe('/invite/:id');
    expect(normalizePagePath('/courses/introduction-to-kubernetes-basics')).toBe(
      '/courses/introduction-to-kubernetes-basics',
    );
    expect(normalizePagePath('/tracks/linux-101-for-beginners-part-2')).toBe(
      '/tracks/linux-101-for-beginners-part-2',
    );
  });

  it('lowercases, collapses slashes, drops trailing slash and origin', () => {
    expect(normalizePagePath('https://app.example.com/Dashboard//Settings/')).toBe('/dashboard/settings');
    expect(normalizePagePath('dashboard')).toBe('/dashboard');
    expect(normalizePagePath('/')).toBe('/');
    expect(normalizePagePath('')).toBe('/');
  });

  it('masks free-text segments outside the slug charset', () => {
    expect(normalizePagePath('/search/john%20doe')).toBe('/search/:id');
  });

  it('caps the stored path at 200 chars', () => {
    expect(normalizePagePath(`/${'a'.repeat(300)}`).length).toBe(200);
  });
});

describe('routeTemplate', () => {
  it('labels requests without a matched route as (unmatched)', () => {
    expect(routeTemplate({ baseUrl: '', routePath: undefined, originalPath: '/x/1' })).toBe('(unmatched)');
  });

  it('joins the base URL captured at match time with the route path', () => {
    expect(
      routeTemplate({
        matchedBaseUrl: '/api/v1/admin',
        baseUrl: '',
        routePath: '/users/:userId',
        originalPath: '/api/v1/admin/users/12',
      }),
    ).toBe('/api/v1/admin/users/:userId');
    expect(
      routeTemplate({ matchedBaseUrl: '/api/v1/labs', baseUrl: '', routePath: '/', originalPath: '/api/v1/labs' }),
    ).toBe('/api/v1/labs');
  });

  it('rebuilds the mount prefix from the real path when baseUrl was restored', () => {
    expect(
      routeTemplate({ baseUrl: '', routePath: '/analytics/:id', originalPath: '/api/v1/admin/analytics/5' }),
    ).toBe('/api/v1/admin/analytics/:id');
  });

  it('uses baseUrl + route when the segment counts agree', () => {
    expect(
      routeTemplate({ baseUrl: '/api/v1/auth', routePath: '/me', originalPath: '/api/v1/auth/me' }),
    ).toBe('/api/v1/auth/me');
  });
});

describe('sqlFingerprint', () => {
  it('collapses whitespace and keeps placeholders', () => {
    expect(sqlFingerprint('select  *\n from `users`\n where `users`.`id` = ?  limit ?')).toBe(
      'select * from `users` where `users`.`id` = ? limit ?',
    );
  });

  it('collapses IN lists', () => {
    expect(sqlFingerprint('select * from `t` where `t`.`id` in (?, ?, ?, ?)')).toBe(
      'select * from `t` where `t`.`id` in (?)',
    );
  });

  it('collapses multi-row VALUES', () => {
    expect(sqlFingerprint('insert into `h` (`a`, `b`) values (?, ?), (?, ?), (?, ?)')).toBe(
      'insert into `h` (`a`, `b`) values (?, ?), ...',
    );
  });

  it('replaces inline string and numeric literals but not identifiers', () => {
    expect(
      sqlFingerprint("select * from `logs` where `type` LIKE '%AI%' and `user_id2` = 42 and x > 3.5"),
    ).toBe('select * from `logs` where `type` LIKE ? and `user_id2` = ? and x > ?');
    expect(sqlFingerprint("select 'john@example.com'")).not.toContain('john');
  });

  it('truncates to 400 chars', () => {
    const long = `select ${Array.from({ length: 200 }, (_, i) => `\`col_${String.fromCharCode(97 + (i % 26))}\``).join(', ')} from t`;
    expect(sqlFingerprint(long).length).toBe(400);
  });
});
