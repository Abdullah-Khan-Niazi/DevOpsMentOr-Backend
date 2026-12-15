import { ValidationError } from '../../../shared/errors';
import type { AuditLogFilter, AuditLogListItem, PaginatedAdminData } from '../dto/admin.dto';
import type { IAdminAuditRepository } from '../repositories/admin-audit.repository';
import { adminAuditRepository } from '../repositories/admin-audit.repository';

const MAX_AUDIT_RANGE_DAYS = 90;
const EXPORT_MAX_ROWS = 5000;

export class AdminAuditService {
  constructor(private readonly logs: IAdminAuditRepository = adminAuditRepository) {}

  async list(filter: AuditLogFilter): Promise<PaginatedAdminData<AuditLogListItem>> {
    if (filter.from && filter.to) {
      const rangeDays = (filter.to.getTime() - filter.from.getTime()) / (24 * 60 * 60 * 1000);
      if (rangeDays > MAX_AUDIT_RANGE_DAYS) {
        throw new ValidationError('Date range exceeds the maximum of 90 days.');
      }
    }

    return this.logs.list(filter);
  }

  /**
   * CSV of the filtered audit log (newest first), at most EXPORT_MAX_ROWS rows. Cells that start
   * with a formula character are prefixed so a spreadsheet never runs them.
   */
  async exportCsv(filter: AuditLogFilter): Promise<{ csv: string; rows: number; truncated: boolean }> {
    const pageSize = 100;
    const items: AuditLogListItem[] = [];
    let truncated = false;
    for (let page = 1; ; page += 1) {
      const result = await this.list({ ...filter, page, pageSize });
      items.push(...result.data);
      if (items.length >= EXPORT_MAX_ROWS) {
        truncated = result.total > EXPORT_MAX_ROWS;
        items.length = Math.min(items.length, EXPORT_MAX_ROWS);
        break;
      }
      if (page >= result.totalPages) break;
    }
    const cell = (value: unknown): string => {
      let text = value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
      if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const header = ['Time', 'Actor', 'Actor email', 'Action', 'Target type', 'Target id', 'IP address', 'Changes'];
    const lines = [header.map(cell).join(',')];
    for (const row of items) {
      lines.push(
        [row.createdAt, row.adminFullName, row.adminEmail, row.action, row.targetType, row.targetId, row.ipAddress, row.changes]
          .map(cell)
          .join(','),
      );
    }
    return { csv: lines.join('\r\n') + '\r\n', rows: items.length, truncated };
  }

  async getMetadata() {
    return this.logs.getMetadata();
  }
}

export const adminAuditService = new AdminAuditService();