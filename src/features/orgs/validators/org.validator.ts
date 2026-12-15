import { z } from 'zod';

const slugPattern = /^[a-z0-9-]+$/;
const hostnamePattern =
  /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/;

/** ORG-01 payload */
export const createOrgSchema = z
  .object({
    name: z.string().min(2, 'Organization name must be at least 2 characters.').max(255),
    slug: z
      .string()
      .min(2, 'Slug must be at least 2 characters.')
      .max(255)
      .regex(slugPattern, 'Slug may only contain lowercase letters, digits and hyphens.'),
    description: z.string().max(2000).optional().nullable(),
    logoUrl: z.string().url('Logo URL must be a valid URL.').optional().nullable(),
    website: z.string().url('Website must be a valid URL.').max(255).optional().nullable(),
    industry: z.string().max(100).optional().nullable(),
    billingEmail: z.string().email('Billing email must be a valid email.').max(255).optional().nullable(),
  })
  .strip();

/** ORG-04 payload */
export const updateOrgSchema = z
  .object({
    name: z.string().min(2).max(255).optional(),
    description: z.string().max(2000).optional().nullable(),
    logoUrl: z.string().url().max(255).optional().nullable(),
    website: z.string().url().max(255).optional().nullable(),
    industry: z.string().max(100).optional().nullable(),
    billingEmail: z.string().email().max(255).optional().nullable(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided.',
  });

/** ORG-05 payload */
export const assignOrgAdminSchema = z
  .object({
    userId: z.coerce.number().int().positive(),
  })
  .strip();

/**
 * Org-admin invitation (platform admin): exactly one of `email` or `userId`.
 * Without a schema a body with neither key was sent as the literal email
 * "undefined".
 */
export const inviteOrgAdminSchema = z
  .object({
    email: z
      .string()
      .trim()
      .toLowerCase()
      .email('Enter a valid email address.')
      .max(255)
      .optional(),
    userId: z.coerce.number().int().positive().optional(),
  })
  .strict()
  .refine((data) => (data.email === undefined) !== (data.userId === undefined), {
    message: 'Provide either an email or a userId.',
    path: ['email'],
  });

/**
 * Org-admin invitation acceptance. The token travels in the BODY only:
 * tokens in query strings end up in access logs and browser history.
 * Length is enforced by the service so a missing or malformed token answers
 * 400 INVITE_TOKEN_INVALID (contracts 0.1), the same as an expired one.
 */
export const acceptOrgAdminSchema = z
  .object({
    token: z.string().trim().optional(),
  })
  .strict();

/** ORG-08 payload */
export const emailDomainSchema = z
  .object({
    domain: z
      .string()
      .min(3, 'Domain must be a valid hostname.')
      .max(253)
      .regex(hostnamePattern, 'Domain must be a valid hostname.')
      .transform((value) => value.trim().toLowerCase()),
  })
  .strip();

/** ORG-09 payload */
export const inviteProfessorSchema = z
  .object({
    email: z.string().email('Invalid professor email.').transform((value) => value.trim().toLowerCase()),
    /** Classes the professor is assigned to automatically once the invitation is accepted. */
    classIds: z.array(z.number().int().positive()).max(25).optional(),
  })
  .strip();

/** CLS-01 payload */
export const createClassSchema = z
  .object({
    className: z.string().min(2, 'Class name must be at least 2 characters.').max(100),
    description: z.string().max(2000).optional().nullable(),
    maxStudents: z.coerce.number().int().min(1, 'Capacity must be at least 1.').max(1000).optional(),
  })
  .strip();

/** CLS-04 payload */
export const updateClassSchema = z
  .object({
    className: z.string().min(2).max(100).optional(),
    description: z.string().max(2000).optional().nullable(),
    maxStudents: z.coerce.number().int().min(1).max(1000).optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided.',
  });

/** CLS-05 payload */
export const assignProfessorSchema = z
  .object({
    professorUserId: z.coerce.number().int().positive(),
  })
  .strip();

/** Direct student enrollment payload */
export const enrollStudentSchema = z
  .object({
    studentUserId: z.coerce.number().int().positive(),
  })
  .strip();

/** CLS-07 payload */
export const inviteStudentsSchema = z
  .object({
    emails: z
      .array(z.string().email('Invalid student email.').transform((value) => value.trim().toLowerCase()))
      .min(1, 'Provide at least one email.')
      .max(50, 'At most 50 emails per invite call.'),
  })
  .strip();

/** Task 3: reusable class join code. */
export const joinClassCodeSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{6,12}$/, 'Class codes contain 6–12 letters and digits.'),
  })
  .strip();

/** ENR-01 query / ENR-02 payload */
export const inviteTokenSchema = z
  .object({
    token: z.string().min(1).max(255),
  })
  .strip();

/** ENR-03 optional class selection for multi-class learners. */
export const myClassQuerySchema = z
  .object({
    classId: z.coerce.number().int().positive().optional(),
  })
  .strip();

/** Class code revocation route params. */
export const classJoinCodeParamSchema = z
  .object({
    classId: z.coerce.number().int().positive(),
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{6,12}$/, 'Class codes contain 6–12 letters and digits.'),
  })
  .strip();

/** ORG-02 query */
export const adminOrgListQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().max(100).optional(),
    industry: z.string().max(100).optional(),
    billing: z.enum(['with', 'without']).optional(),
    createdWithinDays: z.coerce.number().int().min(1).max(3650).optional(),
    sort: z.enum(['newest', 'oldest', 'name_asc', 'name_desc']).default('newest'),
  })
  .strip();

/** GET /org/classes query */
export const orgListQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strip();

/** GET /org/classes query with an optional name/slug search. */
export const orgClassListQuerySchema = orgListQuerySchema.extend({
  search: z.string().trim().max(100).optional(),
});

/**
 * GET /org/users query. Without `page` the endpoint keeps its legacy full-array response (used by
 * pickers and the dashboard); with it the response is one page plus per-role counts.
 */
export const orgUsersQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
    role: z.enum(['org_admin', 'professor', 'org_student']).optional(),
    search: z.string().trim().max(100).optional(),
    sortBy: z.enum(['name', 'role', 'classes', 'enrolledAt']).default('name'),
    sortDir: z.enum(['asc', 'desc']).default('asc'),
  })
  .strip();

/** GET /org/classes/:classId/students query (CLS-06) */
export const rosterQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    includeInactive: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    search: z.string().trim().max(100).optional(),
  })
  .strip();

/** Route params */
export const orgIdParamSchema = z
  .object({
    orgId: z.coerce.number().int().positive(),
  })
  .strip();

export const classIdParamSchema = z
  .object({
    classId: z.coerce.number().int().positive(),
  })
  .strip();

/** Multi-org: switch the active organization to one of the user's memberships. */
export const switchOrgSchema = z
  .object({
    organizationId: z.coerce.number().int().positive(),
  })
  .strip();

export const orgAndClassParamSchema = z
  .object({
    orgId: z.coerce.number().int().positive(),
    classId: z.coerce.number().int().positive(),
  })
  .strip();

export const classAndStudentParamSchema = z
  .object({
    classId: z.coerce.number().int().positive(),
    userId: z.coerce.number().int().positive(),
  })
  .strip();

export const classAndInvitationParamSchema = z
  .object({
    classId: z.coerce.number().int().positive(),
    invitationId: z.coerce.number().int().positive(),
  })
  .strip();

/* ─── chaos sprint: cohort course assignments ─────────────────────────────── */

export const classAndAssignmentParamSchema = z
  .object({
    classId: z.coerce.number().int().positive(),
    assignmentId: z.coerce.number().int().positive(),
  })
  .strip();

export const courseIdParamSchema = z
  .object({
    courseId: z.coerce.number().int().positive(),
  })
  .strip();

export const createAssignmentSchema = z
  .object({
    courseId: z.coerce.number().int().positive(),
    dueDate: z.string().datetime({ offset: true }).optional().nullable(),
    isMandatory: z.boolean().optional(),
  })
  .strip();

export const updateAssignmentSchema = z
  .object({
    dueDate: z.string().datetime({ offset: true }).optional().nullable(),
    isMandatory: z.boolean().optional(),
  })
  .strip()
  .refine(
    (data) => data.dueDate !== undefined || data.isMandatory !== undefined,
    { message: 'Provide a due date or the mandatory flag to update.' },
  );