/**
 * @openapi
 * components:
 *   schemas:
 *     ObsRouteStat:
 *       type: object
 *       properties:
 *         method: { type: string, example: GET }
 *         route: { type: string, example: /api/v1/admin/analytics/overview }
 *         count: { type: integer }
 *         errors: { type: integer, description: 5xx responses }
 *         avgMs: { type: number }
 *         p95Ms: { type: number }
 *     ObsQueryStat:
 *       type: object
 *       properties:
 *         fingerprint: { type: string, description: Literal-free SQL text (max 400 chars) }
 *         count: { type: integer }
 *         avgMs: { type: number }
 *         maxMs: { type: number }
 *         totalMs: { type: number }
 */
export {};
