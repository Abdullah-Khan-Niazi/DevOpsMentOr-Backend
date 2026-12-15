import type { Request, Response } from 'express';
import { sendSuccess } from '../../../shared/utils';
import type { PlanType } from '../dto/billing.dto';
import type { UpdatePlanInput } from '../services/admin-plan.service';
import { adminPlanService } from '../services/admin-plan.service';
import { actorFrom } from './billing-actor';

/** Platform-admin plan catalog endpoints. */
export class AdminPlanController {
  async list(_req: Request, res: Response): Promise<Response> {
    return sendSuccess(res, await adminPlanService.list(), 'Plans retrieved successfully.');
  }

  async update(req: Request, res: Response): Promise<Response> {
    const { planType } = req.params as { planType: PlanType };
    const plan = await adminPlanService.update(
      planType,
      actorFrom(req),
      req.body as UpdatePlanInput,
    );
    return sendSuccess(res, plan, 'Plan updated successfully.');
  }
}

export const adminPlanController = new AdminPlanController();
