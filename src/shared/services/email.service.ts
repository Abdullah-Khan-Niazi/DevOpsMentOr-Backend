import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../../app/config/env';
import { logger } from '../logger';
import { emailStyle } from '../../features/notifications/email/brand-layout';

/**
 * Centralized email dispatch.
 *
 * SMTP credentials come exclusively from the environment. In development,
 * when SMTP_HOST is unset, required messages (e.g. OTP codes) are emitted
 * through the structured Pino logger so flows remain testable offline.
 * Production refuses to send when SMTP is not configured.
 */
/**
 * An unreachable mail server must fail fast: nodemailer's defaults wait minutes,
 * which used to freeze every request that sends mail (invitations, OTP codes).
 */
const MAIL_TIMEOUTS = {
  connectionTimeout: 8_000,
  greetingTimeout: 8_000,
  socketTimeout: 15_000,
} as const;

/** What the recipient needs to know before opening an invitation link. */
export interface InvitationEmailContext {
  inviterName?: string | null;
  organizationName?: string | null;
  className?: string | null;
  /** Human wording for the access being offered, e.g. "student", "professor". */
  roleLabel?: string | null;
  expiresAt?: Date | null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class EmailService {
  private transporter: Transporter | null = null;

  private isConfigured(): boolean {
    const hasGoogleOAuth = Boolean(
      env.GOOGLE_MAIL_REFRESH_TOKEN && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET,
    );
    return hasGoogleOAuth || Boolean(env.SMTP_HOST);
  }

  private ensureTransport(): Transporter {
    if (this.transporter) {
      return this.transporter;
    }

    // Google OAuth2 transport (bypasses blocked SMTP ports via HTTPS token exchange)
    if (env.GOOGLE_MAIL_REFRESH_TOKEN && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
      this.transporter = nodemailer.createTransport({
        service: 'gmail',
        ...MAIL_TIMEOUTS,
        requireTLS: true,
        tls: { minVersion: 'TLSv1.2' },
        auth: {
          type: 'OAuth2',
          user: env.GMAIL_USER || env.SMTP_USER,
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
          refreshToken: env.GOOGLE_MAIL_REFRESH_TOKEN,
        },
      });
      return this.transporter;
    }

    // Standard SMTP transport. TLS is mandatory and never negotiates below
    // TLS 1.2, even when the server advertises opportunistic STARTTLS only.
    this.transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      ...MAIL_TIMEOUTS,
      secure: env.SMTP_PORT === 465,
      requireTLS: true,
      tls: { minVersion: 'TLSv1.2' },
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    });

    return this.transporter;
  }

  /**
   * Every message is rendered from its `email_templates` row (see EmailAdapter). The adapter is loaded
   * lazily because it sends through this service.
   */
  private async render(templateKey: string, values: Record<string, string>) {
    const { emailAdapter } = await import('../../features/notifications/adapters/email.adapter');
    return emailAdapter.renderByKey(templateKey, values);
  }

  async sendOtpEmail(to: string, code: string, purpose: string): Promise<void> {
    const templateKey =
      purpose === 'password reset' ? 'auth_password_reset' : 'auth_email_verification';

    if (!this.isConfigured()) {
      if (env.NODE_ENV === 'production') {
        throw new Error('Email service is not configured; email delivery is unavailable.');
      }

      logger.info(
        { to, purpose, code, ttlMinutes: env.OTP_TTL_MINUTES },
        'Email service not configured (development) - OTP delivered via log',
      );
      return;
    }

    const rendered = await this.render(templateKey, {
      otpCode: code,
      ttlMinutes: String(env.OTP_TTL_MINUTES),
    });
    const transporter = this.ensureTransport();
    await transporter.sendMail({
      from: env.SMTP_FROM,
      to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text ?? undefined,
    });
  }

  /**
   * F3 invitation dispatch. Same fallback policy as OTP emails:
   * dev logs the invite link, production requires configured email transport.
   * The invite URL always points at the frontend accept screen (SCR-F3-08).
   */
  async sendInvitationEmail(
    to: string,
    inviteUrl: string,
    inviteCode?: string,
    context: InvitationEmailContext = {},
  ): Promise<void> {
    const code = inviteCode ?? (new URL(inviteUrl).searchParams.get('token') || '');
    const gatewayUrl = `${env.FRONTEND_URL}/enroll/accept`;
    // The paste-a-code box only understands class/professor/member tokens that the
    // enrollment gateway can resolve; admin links must be opened as links.
    const showCode = new URL(inviteUrl).pathname === '/enroll/accept' && code.length > 0;

    const who = context.inviterName?.trim() || 'Someone';
    const where = [context.className?.trim(), context.organizationName?.trim()]
      .filter(Boolean)
      .join(' at ');
    const role = context.roleLabel?.trim();
    const headline = where
      ? `${who} invited you to join ${where}${role ? ` as ${role}` : ''}.`
      : `${who} invited you to join ${env.APP_NAME}${role ? ` as ${role}` : ''}.`;
    const expiry = context.expiresAt
      ? `This invitation expires on ${context.expiresAt.toUTCString()}.`
      : `This invitation expires in ${env.INVITE_TTL_HOURS} hours.`;

    if (!this.isConfigured()) {
      if (env.NODE_ENV === 'production') {
        throw new Error('Email service is not configured; email delivery is unavailable.');
      }

      logger.info(
        { to, inviteUrl, inviteCode: code, gatewayUrl },
        'Email service not configured (development) - invitation delivered via log',
      );
      return;
    }

    const rendered = await this.render('invitation', {
      headline,
      invitationTarget: where || env.APP_NAME,
      inviteeEmail: to,
      inviteUrl,
      expiryNote: expiry,
      inviteCodeHtml: showCode
        ? `<p style="${emailStyle.p}">Or enter your invitation code at <a href="${escapeHtml(gatewayUrl)}" style="${emailStyle.link}">${escapeHtml(gatewayUrl)}</a>:</p><span style="${emailStyle.codeSmall}">${escapeHtml(code)}</span>`
        : '',
      inviteCodeText: showCode
        ? `Or enter your invitation code at ${gatewayUrl}:\n${code}\n\n`
        : '',
    });
    const transporter = this.ensureTransport();
    await transporter.sendMail({
      from: env.SMTP_FROM,
      to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text ?? undefined,
    });
  }

  /**
   * F8 transactional dispatch used by the notification email adapter.
   * Same fallback policy: development logs the message, production
   * requires email configuration.
   */
  async sendEmail(to: string, subject: string, html: string, text: string | null): Promise<void> {
    if (!this.isConfigured()) {
      if (env.NODE_ENV === 'production') {
        throw new Error('Email service is not configured; email delivery is unavailable.');
      }

      logger.info(
        { to, subject, text: text?.slice(0, 500) },
        'Email service not configured (development) - transactional email delivered via log',
      );
      return;
    }

    const transporter = this.ensureTransport();
    await transporter.sendMail({
      from: env.SMTP_FROM,
      to,
      subject,
      html,
      text: text ?? undefined,
    });
  }
}

export const emailService = new EmailService();
