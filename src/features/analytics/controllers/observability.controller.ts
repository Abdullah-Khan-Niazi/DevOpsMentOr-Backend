import type { Request, Response } from 'express';
import { HTTP_STATUS } from '../../../shared/constants';
import { sendSuccess } from '../../../shared/utils';
import type { ObservabilityRange } from '../dto/observability.dto';
import type { ObservabilityService } from '../services/observability.service';
import { observabilityService } from '../services/observability.service';
import type { PageViewService } from '../services/page-view.service';
import { pageViewService } from '../services/page-view.service';
import type { PageViewBatchInput } from '../validators/analytics.validator';

/** In-house observability dashboard + page-view beacon handlers. */
export class ObservabilityController {
  constructor(
    private readonly service: ObservabilityService = observabilityService,
    private readonly pageViews: PageViewService = pageViewService,
  ) {}

  /** GET /admin/analytics/observability?range=24h|7d|30d */
  async getObservability(req: Request, res: Response): Promise<Response> {
    const range = (req.query.range as ObservabilityRange | undefined) ?? '24h';
    const data = await this.service.getObservability(range);
    return sendSuccess(res, data, 'Observability metrics retrieved successfully.');
  }

  /** POST /telemetry/pageviews (anonymous allowed; user attached when signed in). */
  async ingestPageViews(req: Request, res: Response): Promise<Response> {
    const sub = req.user?.sub;
    const userId = typeof sub === 'string' && /^\d+$/.test(sub) ? sub : null;
    const result = await this.pageViews.ingest(req.body as PageViewBatchInput, userId);
    return sendSuccess(res, result, 'Page views recorded.', HTTP_STATUS.OK);
  }
}

export const observabilityController = new ObservabilityController();
