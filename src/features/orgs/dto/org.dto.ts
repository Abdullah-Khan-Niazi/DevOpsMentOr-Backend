/**
 * F3 response DTOs. All dates are ISO strings; org/class identifiers are
 * numbers. Mirrors the contract §07 endpoint response shapes.
 */

/** ORG-01 create response */
export interface OrgCreatedDto {
  organizationId: number;
  name: string;
  slug: string;
  createdAt: string;
}

/** ORG-02 admin list row / ORG-03 detail base fields */
export interface OrganizationDto {
  organizationId: number;
  name: string;
  slug: string;
  description: string | null;
  logoUrl: string | null;
  website: string | null;
  industry: string | null;
  isVerified: boolean;
  billingEmail: string | null;
  createdAt: string;
}

/** ORG-03 platform admin detail */
export interface OrgAdminDetailDto extends OrganizationDto {
  adminUserId: number | null;
  adminEmail: string | null;
}

/** ORG-02 paginated list */
export interface AdminOrgListDto {
  data: OrganizationDto[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  /** Distinct industries across all organizations (for the filter menu). */
  industries: string[];
}

/** ORG-02 list filters (all optional; `sort` defaults to newest first). */
export interface AdminOrgListFilters {
  search?: string;
  industry?: string;
  billing?: 'with' | 'without';
  createdWithinDays?: number;
  sort?: 'newest' | 'oldest' | 'name_asc' | 'name_desc';
}

/** ORG-06 own-org view (Org Dashboard) */
export interface MyOrgDto extends OrganizationDto {
  stats: {
    classCount: number;
    studentCount: number;
    professorCount: number;
  };
  emailDomain: string | null;
}

/** ORG-10 professor list row */
export interface ProfessorDto {
  userId: number;
  fullName: string | null;
  email: string;
  assignedClassCount: number;
}

/** CLS-02 class list row */
export interface ClassDto {
  classId: number;
  organizationId: number;
  className: string;
  slug: string;
  description: string | null;
  professorUserId: number;
  professorName: string | null;
  maxStudents: number;
  studentCount: number;
  createdAt: string;
}

/** CLS-03 class detail */
export interface ClassDetailDto extends ClassDto {}

/** Reusable, expiring class join code (Redis-backed, no schema change). */
export interface ClassJoinCodeDto {
  code: string;
  expiresAt: string;
}

/** Listed join code with provenance (raw code is never written to audit logs). */
export interface ClassJoinCodeRecordDto extends ClassJoinCodeDto {
  createdBy: number | null;
  createdAt: string | null;
}

/** Result of redeeming a class join code. */
export interface ClassJoinResultDto {
  classId: number;
  className: string;
  organizationName: string;
  alreadyEnrolled: boolean;
}

/** CLS-06 roster row */
export interface RosterStudentDto {
  userId: number;
  fullName: string | null;
  email: string;
  enrolledAt: string;
  isActive: boolean;
}

/** Sorted roster with pagination metadata */
export interface RosterDto {
  data: RosterStudentDto[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/** Class invitation list row (class detail invitations tab) */
export interface InvitationDto {
  invitationId: number;
  inviteeEmail: string;
  status: 'pending' | 'accepted' | 'declined' | 'expired';
  createdAt: string;
  expiresAt: string;
  /** False when the invitation exists but its email could not be delivered. */
  emailDelivered?: boolean;
}

/** CLS-07 invite response */
export interface InviteStudentsResultDto {
  invited: string[];
  skipped: Array<{
    email: string;
    reason: 'domain_mismatch' | 'already_enrolled' | 'invite_pending' | 'staff_member';
  }>;
  /** Invitations that were created but whose email could not be delivered (resend them later). */
  undelivered: string[];
}

/** CLS-08 import response */
export interface ImportSummaryDto {
  totalRows: number;
  successCount: number;
  errors: Array<{ row: number; email: string; reason: string }>;
}

/** ENR-01 public token validation */
export type InviteKind = 'class' | 'professor' | 'org_admin' | 'org_student' | 'learner';

export interface InvitePreviewDto {
  kind: InviteKind;
  inviteeEmail: string;
  className: string | null;
  organizationName: string;
  /** Who sent the invitation (display name), when still known. */
  inviterName: string | null;
  /** True when the invited address already has an account (sign in instead of register). */
  accountExists: boolean;
  /** pending | accepted | expired | revoked */
  status: string;
  expiresAt: string;
}

/** ENR-02 accept response */
export interface EnrollmentAcceptedDto {
  kind: InviteKind;
  /** Set for class invitations so the client can open that class directly. */
  classId?: number;
  className: string | null;
  organizationName: string;
}

/** ENR-03 student my-class */
export interface StudentClassDto {
  classId: number;
  className: string;
  organizationName: string;
  enrolledAt: string;
}

/** Org actor identity used for audit records (mirrors AdminActor). */
export interface OrgActor {
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
  /** JWT roles are used only to shape the response surface; authorization
   * remains permission- and database-membership-based at the route/service. */
  roles?: string[];
}

/** Org members/users view */
export interface OrgUserDto {
  userId: number;
  email: string;
  fullName: string | null;
  username: string;
  status: string;
  role: 'org_admin' | 'professor' | 'org_student';
  classes: Array<{ classId: number; className: string }>;
  enrolledAt: string;
  completedModules: number;
}

export interface OrgUserListQuery {
  page: number;
  pageSize: number;
  role?: OrgUserDto['role'];
  search?: string;
  sortBy: 'name' | 'role' | 'classes' | 'enrolledAt';
  sortDir: 'asc' | 'desc';
}

export interface OrgUserPageDto {
  data: OrgUserDto[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  /** Member counts per role across the whole organization (ignores role/search filters). */
  roleCounts: { all: number; org_admin: number; professor: number; org_student: number };
}

export interface OrgUserDetailDto extends OrgUserDto {
  countryCode: string | null;
  quizzesPassed: number;
  labHours: number;
}

/* ─── chaos sprint: cohort course assignments ─────────────────────────────── */

/** Deadline state is always computed server-side against `now`. */
export type AssignmentDeadlineState =
  | 'completed'
  | 'overdue'
  | 'due_soon'
  | 'on_track'
  | 'no_deadline';

/** CLS-ASSIGN-02/03: a course assigned to a cohort. */
export interface ClassAssignmentDto {
  assignmentId: number;
  classId: number;
  courseId: number;
  courseTitle: string;
  courseSlug: string;
  courseIsPremium: boolean;
  assignedBy: number;
  assignedAt: string;
  dueDate: string | null;
  isMandatory: boolean;
}

/** Staff view: assignment + completion stats for the cohort. */
export interface ClassAssignmentWithStatsDto extends ClassAssignmentDto {
  rosterCount: number;
  completedCount: number;
  overdueCount: number;
  state: AssignmentDeadlineState;
}

/** Student view: assignment through one of their active class memberships. */
export interface StudentAssignmentDto extends ClassAssignmentDto {
  className: string;
  state: AssignmentDeadlineState;
  progressPercent: number;
}

/** Result of the course access formula: assigned ∪ org subscription ∪ free. */
export interface CourseAccessDto {
  courseId: number;
  courseTitle: string;
  canAccess: boolean;
  reason: 'free' | 'platform_admin' | 'assigned' | 'org_subscription' | 'not_entitled' | 'unpublished';
  message?: string;
  assignment?: {
    assignmentId: number;
    classId: number;
    className: string;
    dueDate: string | null;
    isMandatory: boolean;
  };
}