import { createHash } from 'node:crypto';
import {
  OBS_PAGE_PATH_MAX,
  OBS_SQL_FINGERPRINT_MAX,
  OBS_UNMATCHED_ROUTE,
} from './observability.constants';

/** Short stable id (16 hex chars) used for Redis field/key names. */
export function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 16);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_RE = /^\d+$/;
const EMAIL_RE = /@/;
const SAFE_SEGMENT_RE = /^[a-z0-9\-_.~:]+$/;

/**
 * True for opaque tokens: long (>20 chars) base64url-ish segments that carry
 * at least one digit and a 16+ char unbroken chunk. Human slugs such as
 * `introduction-to-kubernetes-basics` are made of short words and survive.
 */
function looksLikeToken(segment: string): boolean {
  if (segment.length <= 20 || !/^[A-Za-z0-9_\-.=~+]+$/.test(segment) || !/\d/.test(segment)) {
    return false;
  }
  return segment.split(/[-_.]/).some((chunk) => chunk.length >= 16);
}

/** Replaces one path segment with `:id` when it identifies a record or a person. */
function normalizeSegment(raw: string): string {
  let segment = raw;
  try {
    segment = decodeURIComponent(raw);
  } catch {
    // keep the raw segment; the safe-charset check below still applies
  }
  if (segment.startsWith(':')) {
    return segment.toLowerCase();
  }
  if (
    NUMERIC_RE.test(segment) ||
    UUID_RE.test(segment) ||
    EMAIL_RE.test(segment) ||
    looksLikeToken(segment)
  ) {
    return ':id';
  }
  const lower = segment.toLowerCase();
  // Anything outside the URL-slug charset (spaces, unicode, quotes...) may be
  // free text typed by a user, so it is never stored verbatim.
  return SAFE_SEGMENT_RE.test(lower) ? lower : ':id';
}

/**
 * Normalizes a client-reported page path for storage: strips origin, query
 * and hash, replaces numeric ids, UUIDs, emails and long tokens with `:id`,
 * lowercases, collapses slashes and drops the trailing slash.
 */
export function normalizePagePath(input: string): string {
  let path = String(input ?? '').trim();
  const cut = path.search(/[?#]/);
  if (cut >= 0) {
    path = path.slice(0, cut);
  }
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(path);
  if (origin) {
    path = path.slice(origin[0].length);
  }
  const segments = path
    .split('/')
    .filter((s) => s.length > 0)
    .map(normalizeSegment);
  const normalized = `/${segments.join('/')}`;
  return normalized.length > OBS_PAGE_PATH_MAX ? normalized.slice(0, OBS_PAGE_PATH_MAX) : normalized;
}

function joinPaths(base: string, path: string): string {
  const joined = `${base}/${path}`.replace(/\/{2,}/g, '/');
  return joined.length > 1 ? joined.replace(/\/$/, '') : joined;
}

function segmentCount(path: string): number {
  return path.split('/').filter((s) => s.length > 0).length;
}

export interface RouteTemplateInput {
  /** `req.baseUrl` captured when the route matched (preferred). */
  matchedBaseUrl?: string;
  /** `req.baseUrl` at response time (restored to a prefix on the error path). */
  baseUrl: string;
  /** `req.route?.path`. */
  routePath: unknown;
  /** Request path without the query string. */
  originalPath: string;
}

/**
 * Express route template for a finished request: `baseUrl + route.path`, or
 * `(unmatched)` when no route handled it. When the captured base URL is
 * missing and the segment counts disagree (Express restores `req.baseUrl`
 * while an error bubbles out of nested routers), the mount prefix is taken
 * from the real path with ids masked.
 */
export function routeTemplate(input: RouteTemplateInput): string {
  const { routePath } = input;
  if (routePath === undefined || routePath === null) {
    return OBS_UNMATCHED_ROUTE;
  }
  const routeStr = typeof routePath === 'string' ? routePath : String(routePath);
  if (input.matchedBaseUrl !== undefined) {
    return joinPaths(input.matchedBaseUrl, routeStr);
  }
  const candidate = joinPaths(input.baseUrl, routeStr);
  const actualSegments = input.originalPath.split('/').filter((s) => s.length > 0);
  if (typeof routePath !== 'string' || segmentCount(candidate) === actualSegments.length) {
    return candidate;
  }
  const routeSegments = segmentCount(routeStr);
  if (routeSegments > actualSegments.length) {
    return candidate;
  }
  const prefix = actualSegments
    .slice(0, actualSegments.length - routeSegments)
    .map(normalizeSegment)
    .join('/');
  return joinPaths(`/${prefix}`, routeStr);
}

/**
 * Literal-free SQL fingerprint: string/number literals become `?`, `IN (?, ?)`
 * lists and multi-row `VALUES (...), (...)` collapse to one group, whitespace
 * collapses, and the result is truncated to 400 chars. Drizzle already
 * parameterizes values, so this mostly guards `sql.raw` and inline literals.
 */
export function sqlFingerprint(sqlText: string): string {
  let s = String(sqlText ?? '');
  s = s.replace(/'(?:[^'\\]|\\.|'')*'/g, '?');
  s = s.replace(/"(?:[^"\\]|\\.)*"/g, '?');
  s = s.replace(/(?<![\w`.$])-?\d+(?:\.\d+)?(?![\w`])/g, '?');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/\bin\s*\(\s*\?(?:\s*,\s*\?)*\s*\)/gi, (m) => (/^in/.test(m) ? 'in (?)' : 'IN (?)'));
  s = s.replace(/\b(values)\s*(\([^()]*\))(?:\s*,\s*\([^()]*\))+/gi, '$1 $2, ...');
  return s.length > OBS_SQL_FINGERPRINT_MAX ? s.slice(0, OBS_SQL_FINGERPRINT_MAX) : s;
}
