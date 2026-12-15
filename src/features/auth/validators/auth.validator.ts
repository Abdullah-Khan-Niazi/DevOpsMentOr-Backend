import { z } from 'zod';

const emailSchema = z
  .string()
  .trim()
  .email('Invalid email address.')
  .transform((v) => v.toLowerCase());

const passwordSchema = z.string().min(8, 'Password must be at least 8 characters.').max(72);
const usernameSchema = z
  .string()
  .trim()
  .min(3, 'Username must be at least 3 characters.')
  .max(50)
  .regex(/^[a-zA-Z0-9_.-]+$/, 'Username can only contain letters, numbers, underscores, periods, and hyphens');
const otpSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Code must be exactly 6 digits.');

const organizationSchema = z
  .object({
    name: z.string({ required_error: 'Organization name is required.' }).trim().min(2, 'Organization name must be at least 2 characters.').max(255),
    slug: z
      .string({ required_error: 'Organization slug is required.' })
      .trim()
      .min(2, 'Slug must be at least 2 characters.')
      .max(255)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with optional hyphens.'),
    description: z.string().trim().max(1000).optional().nullable(),
    website: z.string().trim().url('Enter a valid URL.').optional().nullable().or(z.literal('')),
    industry: z.string().trim().max(100).optional().nullable(),
    billingEmail: emailSchema.optional().nullable().or(z.literal('')),
  })
  .strip();

const baseSignupSchema = z.object({
  username: usernameSchema,
  email: emailSchema,
  password: passwordSchema,
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(100),
  countryCode: z.string().trim().min(2).max(2).optional().nullable(),
});

export const registerSchema = z
  .discriminatedUnion('accountType', [
    baseSignupSchema.extend({ accountType: z.literal('individual') }),
    baseSignupSchema.extend({ accountType: z.literal('organization'), organization: organizationSchema }),
    baseSignupSchema.extend({
      accountType: z.literal('member'),
      invitationCode: z.string().trim().min(1, 'Invitation code is required.'),
    }),
  ]);

export const loginSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(1, 'Password is required.').max(72),
    totpCode: z.string().regex(/^\d{6}$/, 'Code must be exactly 6 digits.').optional().nullable().or(z.literal('')),
  })
  .strip();

export const verifyEmailSchema = z
  .object({
    email: emailSchema,
    code: otpSchema,
  })
  .strip();

export const resendVerificationSchema = z
  .object({
    email: emailSchema,
  })
  .strip();

export const forgotPasswordSchema = z
  .object({
    email: emailSchema,
  })
  .strip();

export const resetPasswordSchema = z
  .object({
    email: emailSchema,
    code: otpSchema,
    newPassword: passwordSchema,
  })
  .strip();

export const setPasswordSchema = z
  .object({
    currentPassword: z.string().optional().nullable(),
    newPassword: passwordSchema,
  })
  .strip();

// The refresh token travels only in the httpOnly `dm_rt` cookie: the body of
// refresh and logout must be empty.
export const refreshTokenSchema = z.object({}).strict();

export const logoutSchema = z.object({}).strict();

export const logoutAllSchema = z.object({}).strict();

const oauthProviderEnum = z.enum(['google', 'github']);

export const oAuthProviderParamSchema = z.object({ provider: oauthProviderEnum });

export const oAuthStartQuerySchema = z
  .object({
    intent: z.enum(['login', 'signup']).default('login'),
    redirect: z.string().max(2048).optional(),
  })
  .strip();

/** Browser-held secret (43-128 base64url chars) whose S256 hash was sent when the flow started. */
const oauthVerifier = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/, 'Invalid verifier.');

/** `POST /auth/oauth/session`: redeem the callback ticket for a session. */
export const oAuthSessionSchema = z
  .object({
    ticket: z.string().regex(/^[0-9a-f]{48}$/, 'Invalid ticket.'),
    verifier: oauthVerifier,
  })
  .strip();

/** `start` query: S256 challenge (43 base64url chars). */
export const oAuthClientChallengeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const oAuthTicketParamSchema = z.object({ ticket: z.string().regex(/^[0-9a-f]{48}$/, 'Invalid ticket.') });

const optionalOAuthFullName = z
  .string()
  .trim()
  .max(100)
  .optional()
  .nullable()
  .transform((v) => (v && v.length >= 2 ? v : undefined));

const optionalOAuthUsername = z
  .string()
  .trim()
  .max(50)
  .regex(/^[a-zA-Z0-9_.-]*$/, 'Username can only contain letters, numbers, underscores, periods, and hyphens')
  .optional()
  .nullable()
  .transform((v) => (v && v.length >= 3 ? v : undefined));

export const oAuthCompleteSchema = z
  .discriminatedUnion('accountType', [
    z.object({
      accountType: z.literal('individual'),
      ticket: z.string({ required_error: 'Missing OAuth session. Please sign in with your provider again.' }).min(1, 'Missing OAuth session.'),
      username: optionalOAuthUsername,
      fullName: optionalOAuthFullName,
    }).strip(),
    z.object({
      accountType: z.literal('organization'),
      ticket: z.string({ required_error: 'Missing OAuth session. Please sign in with your provider again.' }).min(1, 'Missing OAuth session.'),
      username: optionalOAuthUsername,
      fullName: optionalOAuthFullName,
      organization: organizationSchema,
    }).strip(),
    z.object({
      accountType: z.literal('member'),
      ticket: z.string({ required_error: 'Missing OAuth session. Please sign in with your provider again.' }).min(1, 'Missing OAuth session.'),
      username: optionalOAuthUsername,
      fullName: optionalOAuthFullName,
      invitationCode: z.string({ required_error: 'Invitation code is required.' }).trim().min(1, 'Invitation code is required.'),
    }).strip(),
  ]);

export const verify2faSchema = z
  .object({
    // The pending secret is generated and persisted server-side; clients must
    // never propose the secret they are enrolled with.
    code: otpSchema,
  })
  .strip();

export const disable2faSchema = z
  .object({
    code: otpSchema,
    password: z.string().min(1, 'Password is required.').max(72),
  })
  .strip();

export const enable2faSchema = z
  .object({
    code: z.string().regex(/^\d{6}$/).optional(),
  })
  .strip();

export const adminLoginSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(1, 'Password is required.').max(72),
    totpCode: z.string().regex(/^\d{6}$/).optional().nullable().or(z.literal('')),
  })
  .strip();

export const adminInviteSchema = z
  .object({
    email: emailSchema,
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(100),
  })
  .strip();

export const acceptAdminInviteSchema = z
  .object({
    token: z.string().min(1, 'Invitation token is required.'),
    email: emailSchema,
    username: usernameSchema,
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(100),
    password: passwordSchema,
  })
  .strip();

export const createApiTokenSchema = z
  .object({
    tokenName: z.string().trim().min(1).max(100),
    expiresInDays: z.coerce.number().int().positive().max(365).optional(),
  })
  .strip();
/**
 * GET /auth/login-history. Without `page` the legacy array (latest 50) is returned; with it
 * `{ data, page, pageSize, total, totalPages }`.
 */
export const loginHistoryQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strip();
