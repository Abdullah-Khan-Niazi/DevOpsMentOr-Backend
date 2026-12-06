import type { NextFunction, Request, Response } from 'express';
import { env } from '../../app/config';
import { routeTemplate } from './fingerprint';
import { isObservabilityActive, requestMetrics } from './observability.runtime';

/** Paths never recorded: probes, docs, static uploads and the page-view beacon itself. */
const SKIP_EXACT = new Set([
  '/',
  '/health',
  '/ping',
  `${env.API_PREFIX}/health`,
  `${env.API_PREFIX}/ping`,
  `${env.API_PREFIX}/telemetry/pageviews`,
]);
const SKIP_PREFIXES = ['/uploads/', '/api-docs'];

export function shouldSkipRequestMetrics(method: string, path: string): boolean {
  if (method === 'OPTIONS') return true;
  if (SKIP_EXACT.has(path) || SKIP_EXACT.has(path.replace(/\/+$/, ''))) return true;
  return SKIP_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Records method, route template, status and duration of every finished
 * request. `req.route` is wrapped with an accessor so the `baseUrl` that was
 * current when Express matched the route is captured: Express restores
 * `req.baseUrl` while an error bubbles out of nested routers, which would
 * otherwise mislabel every error response.
 */
export function requestMetricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!isObservabilityActive() || shouldSkipRequestMetrics(req.method, req.path)) {
    next();
    return;
  }
  const start = performance.now();
  let matchedBaseUrl: string | undefined;
  let routeValue: unknown;
  try {
    Object.defineProperty(req, 'route', {
      configurable: true,
      enumerable: true,
      get: () => routeValue,
      set: (value: unknown) => {
        routeValue = value;
        matchedBaseUrl = req.baseUrl;
      },
    });
  } catch {
    // fall back to the post-hoc template derivation
  }

  res.once('finish', () => {
    try {
      const route = routeTemplate({
        matchedBaseUrl,
        baseUrl: req.baseUrl,
        routePath: (routeValue as { path?: unknown } | undefined)?.path,
        originalPath: (req.originalUrl || req.url).split('?')[0],
      });
      requestMetrics.record(req.method, route, res.statusCode, performance.now() - start);
    } catch {
      // never surface metrics failures
    }
  });
  next();
}
