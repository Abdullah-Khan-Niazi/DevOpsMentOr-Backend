import { emailStyle as s } from './brand-layout';

/**
 * Built-in email catalog. Every email the platform sends is rendered from an `email_templates` row;
 * these are the rows' starting content (inserted at start-up when missing) and the safety net for
 * `critical` templates: sign-up, password reset and invitations must never silently stop working
 * because an admin switched a template off or removed its link/code placeholder.
 *
 * Placeholder rules (see EmailAdapter.render): values are HTML-escaped in the HTML body, raw in the
 * subject and plain-text body. A placeholder whose name ends in `Html` is a trusted fragment built by
 * the server and is inserted as markup.
 */
export interface EmailTemplateDefault {
  templateKey: string;
  name: string;
  subject: string;
  bodyHtml: string;
  bodyText: string;
  placeholders: string[];
  /** Placeholders that must stay in the HTML body for the email to do its job. */
  required: string[];
  /** Cannot be switched off; falls back to this default when the row is missing or inactive. */
  critical: boolean;
  /** Where the template is sent from, shown in the admin editor. */
  trigger: string;
  samples: Record<string, string>;
  /** Bodies shipped before the brand layout existed; rows still equal to one are upgraded. */
  legacyBodies?: string[];
}

export const EMAIL_TEMPLATE_DEFAULTS: readonly EmailTemplateDefault[] = [
  {
    templateKey: 'auth_email_verification',
    name: 'Email verification code',
    subject: 'Your {{appName}} verification code',
    bodyHtml: `<h1 style="${s.h1}">Verify your email</h1>
<p style="${s.p}">Enter this code to confirm your email address and finish creating your account.</p>
<span style="${s.code}">{{otpCode}}</span>
<p style="${s.p}">The code expires in {{ttlMinutes}} minutes.</p>
<p style="${s.small}">If you did not request this, you can safely ignore this email.</p>`,
    bodyText:
      'Your {{appName}} verification code is {{otpCode}}.\nIt expires in {{ttlMinutes}} minutes.\n\nIf you did not request this, you can safely ignore this email.',
    placeholders: ['{{appName}}', '{{otpCode}}', '{{ttlMinutes}}'],
    required: ['{{otpCode}}'],
    critical: true,
    trigger: 'Sign-up and resend verification',
    samples: { otpCode: '482913', ttlMinutes: '10' },
  },
  {
    templateKey: 'auth_password_reset',
    name: 'Password reset code',
    subject: 'Your {{appName}} password reset code',
    bodyHtml: `<h1 style="${s.h1}">Reset your password</h1>
<p style="${s.p}">Use this code to choose a new password for your account.</p>
<span style="${s.code}">{{otpCode}}</span>
<p style="${s.p}">The code expires in {{ttlMinutes}} minutes.</p>
<p style="${s.small}">If you did not ask to reset your password, ignore this email. Your password stays as it is.</p>`,
    bodyText:
      'Your {{appName}} password reset code is {{otpCode}}.\nIt expires in {{ttlMinutes}} minutes.\n\nIf you did not ask to reset your password, ignore this email. Your password stays as it is.',
    placeholders: ['{{appName}}', '{{otpCode}}', '{{ttlMinutes}}'],
    required: ['{{otpCode}}'],
    critical: true,
    trigger: 'Forgot password',
    samples: { otpCode: '716204', ttlMinutes: '10' },
  },
  {
    templateKey: 'invitation',
    name: 'Invitation',
    subject: 'You have been invited to {{invitationTarget}} on {{appName}}',
    bodyHtml: `<h1 style="${s.h1}">{{headline}}</h1>
<p style="${s.p}">Open the invitation with this email address ({{inviteeEmail}}). If you do not have an account yet, you can create one from the same page.</p>
<p style="margin:24px 0;"><a href="{{inviteUrl}}" style="${s.button}">Accept invitation</a></p>
{{inviteCodeHtml}}
<p style="${s.small}">{{expiryNote}}</p>`,
    bodyText:
      '{{headline}}\n\nAccept the invitation:\n{{inviteUrl}}\n\n{{inviteCodeText}}Sign in or register with this email address ({{inviteeEmail}}).\n{{expiryNote}}',
    placeholders: [
      '{{appName}}',
      '{{headline}}',
      '{{invitationTarget}}',
      '{{inviteeEmail}}',
      '{{inviteUrl}}',
      '{{inviteCodeHtml}}',
      '{{inviteCodeText}}',
      '{{expiryNote}}',
    ],
    required: ['{{inviteUrl}}'],
    critical: true,
    trigger: 'Class, organization, professor and admin invitations',
    samples: {
      headline:
        'Maya Chen invited you to join Kubernetes Foundations at Northwind Academy as student.',
      invitationTarget: 'Kubernetes Foundations at Northwind Academy',
      inviteeEmail: 'alex@example.com',
      inviteUrl: 'https://app.example.com/enroll/accept?token=sample',
      inviteCodeHtml: `<p style="${s.p}">Or enter your invitation code on the enrollment page:</p><span style="${s.codeSmall}">sample-invite-code</span>`,
      inviteCodeText:
        'Or enter your invitation code on the enrollment page:\nsample-invite-code\n\n',
      expiryNote: 'This invitation expires in 72 hours.',
    },
  },
  {
    templateKey: 'notification_generic',
    name: 'Platform notification',
    subject: '{{appName}} notification',
    bodyHtml: `<h1 style="${s.h1}">Hi {{userName}},</h1>
<p style="${s.p}">{{message}}</p>`,
    bodyText: 'Hi {{userName}},\n\n{{message}}',
    placeholders: ['{{userName}}', '{{message}}'],
    required: ['{{message}}'],
    critical: false,
    trigger: 'Any in-app notification the user has email switched on for',
    samples: { message: 'Your lab session has finished. Review the result in your dashboard.' },
    legacyBodies: ['<p>Hi {{userName}},</p><p>{{message}}</p>'],
  },
  {
    templateKey: 'event_registration_confirmation',
    name: 'Event registration confirmation',
    subject: 'You are registered for {{eventTitle}}',
    bodyHtml: `<h1 style="${s.h1}">You are registered</h1>
<p style="${s.p}">Hi {{userName}}, your registration for <strong style="color:#fdfcfa;">{{eventTitle}}</strong> is confirmed.</p>
<p style="${s.small}">Starts: {{eventStart}}</p>`,
    bodyText:
      'Hi {{userName}},\n\nYour registration for {{eventTitle}} is confirmed.\nStarts: {{eventStart}}',
    placeholders: ['{{userName}}', '{{eventTitle}}', '{{eventStart}}'],
    required: ['{{eventTitle}}'],
    critical: false,
    trigger: 'Registering for an event',
    samples: {
      eventTitle: 'Live Kubernetes Q&A',
      eventStart: 'Friday, 19 December 2026, 17:00 UTC',
    },
    legacyBodies: [
      '<p>Hi {{userName}},</p><p>Your registration for <strong>{{eventTitle}}</strong> is confirmed.</p><p>Starts: {{eventStart}}</p>',
    ],
  },
  {
    templateKey: 'announcement_notice',
    name: 'Announcement notice',
    subject: '{{announcementTitle}}',
    bodyHtml: `<h1 style="${s.h1}">{{announcementTitle}}</h1>
<p style="${s.p}">Hi {{userName}},</p>
<p style="${s.p}">{{announcementContent}}</p>`,
    bodyText: 'Hi {{userName}},\n\n{{announcementContent}}',
    placeholders: ['{{userName}}', '{{announcementTitle}}', '{{announcementContent}}'],
    required: ['{{announcementContent}}'],
    critical: false,
    trigger: 'Publishing an announcement with email delivery switched on',
    samples: {
      announcementTitle: 'Scheduled maintenance on Sunday',
      announcementContent:
        'Labs will be unavailable between 02:00 and 03:00 UTC while we upgrade the lab hosts.',
    },
    legacyBodies: ['<p>Hi {{userName}},</p><p>{{announcementContent}}</p>'],
  },
];

export function findEmailTemplateDefault(templateKey: string): EmailTemplateDefault | undefined {
  return EMAIL_TEMPLATE_DEFAULTS.find((d) => d.templateKey === templateKey);
}
