import type { Request, Response } from 'express';
import { sendSuccess } from '../../../shared/utils';
import { orgBillingService } from '../services/org-billing.service';
import { userIdFrom } from './billing-actor';

/** F9 org admin billing endpoints (BIL-23/24), scoped to the caller's org. */
export class OrgBillingController {
  /** BIL-23: org plan, seat usage, org invoices and payment status. */
  async getOverview(req: Request, res: Response): Promise<Response> {
    const query = req.query as unknown as { page: number; pageSize: number };
    const overview = await orgBillingService.getOverview(userIdFrom(req), query.page, query.pageSize);
    return sendSuccess(res, overview, 'Organization billing retrieved successfully.');
  }

  /** BIL-24: signed PDF URL for an invoice of the caller's org. */
  async downloadInvoice(req: Request, res: Response): Promise<Response> {
    const url = await orgBillingService.getInvoiceDownloadUrl(userIdFrom(req), Number(req.params.id));
    return sendSuccess(res, { signedUrl: url }, 'Invoice document retrieved successfully.');
  }
}

export const orgBillingController = new OrgBillingController();
