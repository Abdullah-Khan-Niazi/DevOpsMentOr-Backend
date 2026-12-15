import type { Request, Response } from 'express';
import { sendSuccess } from '../../../shared/utils';
import type { AuditLogFilter } from '../dto/admin.dto';
import { adminAuditService } from '../services/admin-audit.service';
import { auditLogService } from '../services/audit-log.service';
import { AUDIT_ACTIONS } from '../../../shared/constants';

export class AdminAuditController {
  async list(req: Request, res: Response): Promise<Response> {
    const query = req.query as unknown as {
      page: number;
      pageSize: number;
      action?: string;
      targetType?: string;
      search?: string;
      from?: string;
      to?: string;
    };

    const filter: AuditLogFilter = {
      page: query.page,
      pageSize: query.pageSize,
      action: query.action,
      targetType: query.targetType,
      search: query.search,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    };

    const result = await adminAuditService.list(filter);
    return sendSuccess(res, result, 'Audit logs retrieved successfully.');
  }

  /** CSV download of the filtered log. The export itself is recorded in the log. */
  async exportCsv(req: Request, res: Response): Promise<Response | void> {
    const query = req.query as unknown as { action?: string; targetType?: string; search?: string; from?: string; to?: string };
    const filter: AuditLogFilter = {
      page: 1,
      pageSize: 100,
      action: query.action,
      targetType: query.targetType,
      search: query.search,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    };
    const { csv, rows, truncated } = await adminAuditService.exportCsv(filter);
    await auditLogService.record({
      adminUserId: Number(req.user?.sub),
      action: AUDIT_ACTIONS.EXPORT_AUDIT_LOGS,
      targetType: 'audit_log',
      targetId: null,
      changes: { rows, truncated, filter: { action: query.action, targetType: query.targetType, search: query.search, from: query.from, to: query.to } },
      ipAddress: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
    });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-log-${stamp}.csv"`);
    res.setHeader('X-Export-Truncated', truncated ? 'true' : 'false');
    return res.status(200).send(csv);
  }

  async getMetadata(_req: Request, res: Response): Promise<Response> {
    const result = await adminAuditService.getMetadata();
    return sendSuccess(res, result, 'Audit metadata retrieved successfully.');
  }
}

export const adminAuditController = new AdminAuditController();