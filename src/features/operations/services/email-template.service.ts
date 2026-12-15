import { AUDIT_ACTIONS } from '../../../shared/constants';
import { BadRequestError, NotFoundError } from '../../../shared/errors';
import { env } from '../../../app/config';
import { emailService } from '../../../shared/services';
import { findEmailTemplateDefault } from '../../notifications/email/template-defaults';
import { emailAdapter } from '../../../features/notifications';
import type {
  EmailTemplateDto,
  EmailTemplatePreviewDto,
  EmailTemplateTestSendDto,
} from '../dto/operations.dto';
import type { IOperationsRepository } from '../repositories/operations.repository';
import { operationsRepository } from '../repositories/operations.repository';
import type { AuditLogService } from '../../../features/admin/services/audit-log.service';
import { auditLogService } from '../../../features/admin/services/audit-log.service';

/** Identity of the platform admin performing a mutation (for audit rows). */
export interface AdminActor {
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
}

/**
 * F8 §07 email template management (OPS-35..37).
 *
 * - Updates are audit-logged (AUDIT_ACTIONS.UPDATE_EMAIL_TEMPLATE).
 * - Preview renders the template with sample placeholder values through the
 *   shared EmailAdapter renderer (no SMTP dispatch).
 */
export interface EmailTemplateServiceDeps {
  repo: Pick<
    IOperationsRepository,
    'listEmailTemplates' | 'findEmailTemplateById' | 'updateEmailTemplate' | 'findUserEmail'
  >;
  audit: Pick<AuditLogService, 'record'>;
}

function defaultDeps(): EmailTemplateServiceDeps {
  return { repo: operationsRepository, audit: auditLogService };
}

function meta(
  templateKey: string,
): Pick<EmailTemplateDto, 'critical' | 'requiredPlaceholders' | 'trigger'> {
  const def = findEmailTemplateDefault(templateKey);
  return {
    critical: def?.critical ?? false,
    requiredPlaceholders: def?.required ?? [],
    trigger: def?.trigger ?? null,
  };
}

function toDto(row: {
  templateId: number;
  templateKey: string;
  name: string;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  placeholders: string[] | null;
  isActive: boolean;
  updatedAt: Date;
}): EmailTemplateDto {
  return {
    templateId: row.templateId,
    templateKey: row.templateKey,
    name: row.name,
    subject: row.subject,
    bodyHtml: row.bodyHtml,
    bodyText: row.bodyText,
    placeholders: row.placeholders,
    isActive: row.isActive,
    updatedAt: row.updatedAt.toISOString(),
    ...meta(row.templateKey),
  };
}

export class EmailTemplateService {
  constructor(private readonly deps: EmailTemplateServiceDeps = defaultDeps()) {}

  /** OPS-35: list all templates. */
  async list(): Promise<EmailTemplateDto[]> {
    const rows = await this.deps.repo.listEmailTemplates();
    return rows.map(toDto);
  }

  /** OPS-36: update a template (subject, body, active flag). */
  async update(
    actor: AdminActor,
    templateId: number,
    patch: { subject?: string; bodyHtml?: string; bodyText?: string; isActive?: boolean },
  ): Promise<EmailTemplateDto> {
    const existing = await this.deps.repo.findEmailTemplateById(templateId);
    if (!existing) {
      throw new NotFoundError('Email template not found.');
    }

    const def = findEmailTemplateDefault(existing.templateKey);
    if (def?.critical && patch.isActive === false) {
      throw new BadRequestError(
        `"${existing.name}" is needed for sign-in and invitations and cannot be switched off.`,
      );
    }
    if (patch.bodyHtml !== undefined && def) {
      const missing = def.required.filter((token) => !patch.bodyHtml?.includes(token));
      if (missing.length > 0) {
        throw new BadRequestError(
          `The HTML body must keep ${missing.join(', ')}; without it the email cannot do its job.`,
        );
      }
    }

    await this.deps.repo.updateEmailTemplate(templateId, patch);

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.UPDATE_EMAIL_TEMPLATE,
      targetType: 'email_template',
      targetId: templateId,
      changes: {
        before: { subject: existing.subject },
        after: { subject: patch.subject ?? existing.subject },
      },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    const updated = await this.deps.repo.findEmailTemplateById(templateId);
    if (!updated) {
      throw new NotFoundError('Email template not found.');
    }
    return toDto(updated);
  }

  /** OPS-37: render a template with sample placeholder values. */
  async preview(
    templateId: number,
    draft: { subject?: string; bodyHtml?: string; bodyText?: string | null } = {},
  ): Promise<EmailTemplatePreviewDto> {
    const template = await this.deps.repo.findEmailTemplateById(templateId);
    if (!template) {
      throw new NotFoundError('Email template not found.');
    }

    const samples: Record<string, string> = {
      appName: 'DevOpsMentOr',
      userName: 'Alex Learner',
      otpCode: '123456',
      inviteUrl: 'https://app.devopsmentor.io/invite/accept',
      message: 'This is a sample message.',
      linkUrl: 'https://app.devopsmentor.io',
      eventTitle: 'Sample Webinar',
      announcementTitle: 'Sample Announcement',
    };
    Object.assign(samples, findEmailTemplateDefault(template.templateKey)?.samples ?? {});
    for (const key of template.placeholders ?? []) {
      const name = key.replace(/[{}]/g, '');
      if (!(name in samples)) {
        samples[name] = `sample_${name}`;
      }
    }

    const rendered = emailAdapter.render(
      {
        subject: draft.subject ?? template.subject,
        bodyHtml: draft.bodyHtml ?? template.bodyHtml,
        bodyText: draft.bodyText === undefined ? template.bodyText : draft.bodyText,
      },
      samples,
    );

    return {
      templateId: template.templateId,
      subject: rendered.subject,
      bodyHtml: rendered.html,
      bodyText: rendered.text,
    };
  }

  /** Sends the rendered sample to the acting admin's own address, so the real inbox look can be checked. */
  async testSend(actor: AdminActor, templateId: number): Promise<EmailTemplateTestSendDto> {
    const preview = await this.preview(templateId);
    const recipient = await this.deps.repo.findUserEmail(actor.userId);
    if (!recipient) {
      throw new NotFoundError('Your account has no email address.');
    }
    await emailService.sendEmail(
      recipient,
      `[Test] ${preview.subject}`,
      preview.bodyHtml,
      preview.bodyText,
    );
    return {
      templateId,
      sentTo: recipient,
      delivered: Boolean(env.SMTP_HOST || env.GOOGLE_MAIL_REFRESH_TOKEN),
    };
  }
}

export const emailTemplateService = new EmailTemplateService();
