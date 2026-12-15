import { eq } from 'drizzle-orm';
import { db } from '../../../app/database';
import { emailTemplates } from '../../../app/database/schema';
import { env } from '../../../app/config';
import { emailService } from '../../../shared/services';
import { logger } from '../../../shared/logger';
import { wrapBrandLayout } from '../email/brand-layout';
import { EMAIL_TEMPLATE_DEFAULTS, findEmailTemplateDefault } from '../email/template-defaults';

/**
 * F8 §08 transactional email adapter.
 *
 * Renders an `email_templates` row with placeholder substitution and
 * dispatches it through the centralized email service. Templates with
 * `is_active = FALSE` are silently skipped (invariant 13). Provider
 * configuration comes exclusively from `.env` via the shared service.
 */

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string | null;
}

export interface EmailAdapterDeps {
  findTemplate(templateKey: string): Promise<
    | {
        templateKey: string;
        name: string;
        subject: string;
        bodyHtml: string;
        bodyText: string | null;
        placeholders: string[] | null;
        isActive: boolean;
      }
    | undefined
  >;
  insertTemplate(row: {
    templateKey: string;
    name: string;
    subject: string;
    bodyHtml: string;
    bodyText: string;
    placeholders: string[];
  }): Promise<void>;
  upgradeTemplate(
    templateKey: string,
    patch: { bodyHtml: string; bodyText: string; placeholders: string[] },
  ): Promise<void>;
}

function defaultDeps(): EmailAdapterDeps {
  return {
    async findTemplate(templateKey: string) {
      const rows = await db
        .select()
        .from(emailTemplates)
        .where(eq(emailTemplates.templateKey, templateKey))
        .limit(1);
      return rows[0];
    },
    async insertTemplate(row) {
      await db.insert(emailTemplates).values({ ...row, isActive: true });
    },
    async upgradeTemplate(templateKey, patch) {
      await db.update(emailTemplates).set(patch).where(eq(emailTemplates.templateKey, templateKey));
    },
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

type StoredTemplate = NonNullable<Awaited<ReturnType<EmailAdapterDeps['findTemplate']>>>;

export class EmailAdapter {
  constructor(private readonly deps: EmailAdapterDeps = defaultDeps()) {}

  /**
   * Renders the template with the provided placeholder values. Unmatched `{{...}}` tokens are left
   * untouched so previews never crash. Values are HTML-escaped in the HTML body and used raw in the
   * subject and plain-text body; a name ending in `Html` is a trusted server-built fragment. A full
   * document is wrapped in the brand layout unless the body already is one, so a preview shows exactly
   * what is sent.
   */
  render(
    template: { subject: string; bodyHtml: string; bodyText: string | null },
    values: Record<string, string>,
  ): RenderedEmail {
    const substitute = (source: string, asHtml: boolean): string =>
      source.replace(/\{\{(\w+)\}\}/g, (match, key: string) => {
        const value = values[key];
        if (value === undefined) return match;
        return asHtml && !key.endsWith('Html') ? escapeHtml(value) : value;
      });

    const subject = substitute(template.subject, false);
    const body = substitute(template.bodyHtml, true);
    const html = /<html[\s>]/i.test(body)
      ? body
      : wrapBrandLayout(body, {
          appName: values.appName ?? env.APP_NAME,
          appUrl: env.FRONTEND_URL,
          preheader: subject,
        });

    return {
      subject,
      html,
      text: template.bodyText === null ? null : substitute(template.bodyText, false),
    };
  }

  /**
   * The stored row, except that a critical template (verification, reset, invitation) that is missing
   * or switched off falls back to the built-in default so those flows cannot be broken from the admin.
   */
  async resolveTemplate(templateKey: string): Promise<StoredTemplate | undefined> {
    const stored = await this.deps.findTemplate(templateKey);
    const fallback = findEmailTemplateDefault(templateKey);
    if (fallback?.critical && (!stored || !stored.isActive)) {
      return {
        templateKey,
        name: fallback.name,
        subject: fallback.subject,
        bodyHtml: fallback.bodyHtml,
        bodyText: fallback.bodyText,
        placeholders: fallback.placeholders,
        isActive: true,
      };
    }
    return stored;
  }

  /** Renders a template by key for callers that send it themselves (OTP and invitations). */
  async renderByKey(templateKey: string, values: Record<string, string>): Promise<RenderedEmail> {
    const template = await this.resolveTemplate(templateKey);
    if (!template) {
      throw new Error(`Email template "${templateKey}" does not exist.`);
    }
    return this.render(template, { appName: env.APP_NAME, ...values });
  }

  /**
   * Dispatch hook consumed by NotificationService. Renders the active template and sends.
   */
  async dispatch(
    templateKey: string,
    to: string,
    recipientName: string,
    values: Record<string, string>,
  ): Promise<boolean> {
    const template = await this.resolveTemplate(templateKey);
    if (!template || !template.isActive) {
      logger.info({ templateKey }, 'Email template missing or inactive - dispatch skipped');
      return false;
    }

    const rendered = this.render(template, {
      appName: env.APP_NAME,
      userName: recipientName,
      ...values,
    });

    await emailService.sendEmail(to, rendered.subject, rendered.html, rendered.text);
    return true;
  }

  /**
   * Start-up sync of the built-in catalog: inserts missing rows, and upgrades a row only while its
   * body is still byte-identical to a body this platform shipped earlier, so admin edits are kept.
   */
  async syncDefaults(): Promise<{ inserted: number; upgraded: number }> {
    let inserted = 0;
    let upgraded = 0;
    for (const def of EMAIL_TEMPLATE_DEFAULTS) {
      const row = await this.deps.findTemplate(def.templateKey);
      if (!row) {
        await this.deps.insertTemplate({
          templateKey: def.templateKey,
          name: def.name,
          subject: def.subject,
          bodyHtml: def.bodyHtml,
          bodyText: def.bodyText,
          placeholders: def.placeholders,
        });
        inserted += 1;
      } else if (def.legacyBodies?.includes(row.bodyHtml)) {
        await this.deps.upgradeTemplate(def.templateKey, {
          bodyHtml: def.bodyHtml,
          bodyText: def.bodyText,
          placeholders: def.placeholders,
        });
        upgraded += 1;
      }
    }
    return { inserted, upgraded };
  }
}

export const emailAdapter = new EmailAdapter();
