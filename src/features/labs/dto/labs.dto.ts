import type { LabMode, LabSpecIssue, LabSpecV3, LabStepKind } from './lab-spec.dto';

/**
 * F6 response DTOs. All dates are ISO strings. Mirrors the contract §05
 * domain interfaces and the §07 endpoint response shapes. Learner DTOs are
 * allowlists built field by field: step checks, setup scripts, accepted
 * answers and unrevealed hints never appear in them (contracts §0.2).
 */

export type LabType = 'pro_lab' | 'sherlock' | 'vip_lab';
export type VpnRegion = 'US' | 'EU' | 'ASIA' | 'AUSTRALIA' | 'SOUTH_AMERICA' | 'AFRICA';
export type LabInstanceStatus = 'pending' | 'running' | 'stopped' | 'terminated' | 'error';
export type TrackContentType = 'lab' | 'course';

export interface LabDto {
  labId: number;
  labName: string;
  slug: string;
  description: string | null;
  difficultyId: number;
  difficultyName: string | null;
  categoryId: number | null;
  categoryName: string | null;
  labType: LabType;
  isActive: boolean;
  isPremium: boolean;
  estimatedHours: number;
  networkDiagramUrl: string | null;
  isStarted: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Sherlock detail: question text and hints only. Answers NEVER leave the server. */
export interface SherlockDetailDto {
  sherlockId: number;
  labId: number;
  evidenceFileUrl: string | null;
  evidenceFileSize: number | null;
  fileHash: string | null;
  questions: Array<{ id: string; text: string; hint: string | null }>;
  requiredCorrectAnswers: number;
}

/** A running environment's web service (`services` of the engine response). */
export interface LabServiceDto {
  port: number;
  label: string;
  url: string;
}

/** Learner-visible task: its steps are referenced by id (`stepIds` in spec order). */
export interface LearnerLabTaskDto {
  id: string;
  title: string;
  instructions: string;
  stepIds: string[];
}

/** Resolved by `contentResourceService.resolveLabResources` (lab, then module, then course deck). */
export interface LabResourcesDto {
  deck: { fileId: number; title: string; source: 'lab' | 'module' | 'course' } | null;
  hasWalkthrough: boolean;
}

/** One step of a lab as shown before starting it (no instructions, hints or checks). */
export interface LabStepSummaryDto {
  stepId: string;
  taskId: string;
  position: number;
  title: string;
  kind: LabStepKind;
  points: number;
}

/**
 * LAB-02 public lab detail. Built field by field from the v2 spec: checks,
 * setup scripts, accepted answers and hints never appear here (D21).
 */
export interface LabDetailDto extends LabDto {
  /** False when anonymous. */
  isCompleted: boolean;
  /** Null when the lab has no runnable v2 spec. */
  mode: LabMode | null;
  /** Markdown, stored verbatim (the frontend sanitizes). */
  scenarioIntro: string;
  stepCount: number;
  /** Sum of step points plus the completion bonus. */
  pointsAvailable: number;
  /** Scaled completion bonus (`labCompletionBonus`): the same number that is paid and shown on completion. */
  completionBonus: number;
  tasks: LearnerLabTaskDto[];
  steps: LabStepSummaryDto[];
  resources: LabResourcesDto;
  sherlock: SherlockDetailDto | null;
}

/* ── Lab steps (contracts §4.1) ─────────────────────────────────────────── */

export type LabStepStatus = 'locked' | 'current' | 'passed';

export interface LearnerLabStepDto {
  stepId: string;
  taskId: string;
  position: number;
  title: string;
  kind: LabStepKind;
  /** Which environment tabs the step needs: terminal only, web UI only, or both. */
  surface: 'terminal' | 'gui' | 'both';
  /** Web service port shown for `gui`/`both` steps (step port, else the lab's); null for terminal steps. */
  servicePort: number | null;
  status: LabStepStatus;
  /** Markdown; null while the step is locked. */
  instructions: string | null;
  points: number;
  pointsAwarded: number;
  passedAt: string | null;
  /** `setup.length > 0 || kind === 'question'`. */
  requiresStage: boolean;
  /** Set when the step was staged on the learner's active instance of this lab. */
  stagedOnInstanceId: number | null;
  /** Per-step hint cost (`step.hintCost`, not scaled by the difficulty multiplier). */
  hints: {
    total: number;
    revealed: Array<{ hintIndex: number; text: string }>;
    nextHintIndex: number | null;
    cost: number;
  };
  /** Per-step penalties (`step.wrongPenalty` / `step.guessPenalty`); both 0 for task steps. */
  penalties: { wrongAnswer: number; guess: number };
}

export interface LabStepsStateDto {
  labId: number;
  slug: string;
  labName: string;
  mode: LabMode;
  scenarioIntro: string;
  /** Which view of the environment opens first; terminal first unless the spec says otherwise. */
  surface: { primary: 'terminal' | 'service'; servicePort: number | null };
  tasks: LearnerLabTaskDto[];
  steps: LearnerLabStepDto[];
  resources: LabResourcesDto;
  currentStepId: string | null;
  completedAt: string | null;
  /** Scaled completion bonus (`spec.completionBonus` times the difficulty multiplier). */
  completionBonus: number;
  totals: {
    pointsAvailable: number;
    pointsEarned: number;
    hintPenalties: number;
    wrongAnswerPenalties: number;
    guessPenalties: number;
  };
  /** Non-null only when the learner's active instance belongs to this lab. */
  activeInstance: {
    instanceId: number;
    status: LabInstanceStatus;
    expiresAt: string | null;
    terminalWsUrl: string | null;
    services: LabServiceDto[];
  } | null;
  /** The learner's active instance of ANOTHER lab (the frontend offers to end it). */
  otherActiveInstance: { instanceId: number; labId: number; labName: string } | null;
  /**
   * True when the learner has passed steps (lab not completed) that were passed in an earlier environment:
   * there is no active instance for this lab, or the active instance is not the one they were passed on.
   * The UI warns that the machine does not contain that work and offers `POST /labs/:labId/reset`.
   */
  environmentStale: boolean;
}

/** Result of `POST /labs/:labId/reset`: the fresh snapshot plus what the reset did. */
export interface LabProgressResetResultDto {
  /** Same DTO as `GET /labs/:labId/steps` (every step back to locked/current, no passed steps). */
  state: LabStepsStateDto;
  reset: {
    labId: number;
    /** The lab had a completion marker before the reset. */
    wasCompleted: boolean;
    /** XP for this lab was already paid earlier; re-passing steps and re-completing pays nothing again. */
    xpAlreadyAwarded: boolean;
    /** Deleted progress rows by kind. */
    removed: { stepsPassed: number; attempts: number; hintsRevealed: number; stages: number; completions: number };
  };
}

/** XP change produced by a mutation plus the resulting balance. */
export interface XpDeltaDto {
  delta: number;
  balance: number;
}

export type LabStepCheckReason = 'passed' | 'not_passed' | 'timeout' | 'wrong_answer';

export interface LabStepCheckResultDto {
  stepId: string;
  passed: boolean;
  alreadyPassed: boolean;
  reason: LabStepCheckReason;
  /** Generic message; never stdout/stderr or hint text. */
  message: string;
  /** Question steps only: no shell command was run since the step was staged. */
  guessed: boolean;
  pointsAwarded: number;
  penalties: { wrongAnswer: number; guess: number };
  nextStepId: string | null;
  labCompleted: boolean;
  completion: null | {
    completedAt: string;
    /** The scaled bonus of the lab (the amount the lab is worth). */
    completionBonus: number;
    /** What this completion actually paid: 0 when the bonus was already paid before a progress reset. */
    bonusAwarded: number;
    completedLessonIds: number[];
  };
  xp: XpDeltaDto;
}

export interface LabStepStageResultDto {
  stepId: string;
  instanceId: number;
  stagedAt: string;
  setupRan: boolean;
}

export interface HintRevealResultDto {
  stepId: string;
  hintIndex: number;
  text: string;
  alreadyRevealed: boolean;
  penaltyApplied: number;
  remaining: number;
  xp: XpDeltaDto;
}

/** Active instance summary consumed by admin dashboards (§02). */
export interface ActiveLabInstance {
  instanceId: number;
  userId: number;
  labId: number;
  labName: string;
  status: LabInstanceStatus;
  startedAt: string;
  expiresAt: string | null;
  assignedIp: string | null;
  username: string | null;
}

/**
 * LAB-03 201 payload. No credential is generated or returned: the container
 * never used the old root password (D27).
 */
export interface ProvisionInstanceDto {
  instanceId: number;
  labId: number;
  labSlug: string;
  status: 'pending' | 'running';
  hostname: string | null;
  assignedIp: string | null;
  sshPort: number;
  /** The engine's `terminalUrl` (the field keeps its historical name). */
  terminalWsUrl: string;
  services: LabServiceDto[];
  expiresAt: string;
  vpnAssignment: {
    ovpnConfigUrl: string | null;
  };
}

/** LAB-04 active instance payload: no credential fields. */
export interface ActiveInstanceDto {
  instanceId: number;
  labId: number;
  labName: string;
  slug: string;
  status: LabInstanceStatus;
  hostname: string | null;
  assignedIp: string | null;
  sshPort: number;
  ramGb: number;
  cpuCores: number;
  diskGb: number;
  startedAt: string;
  expiresAt: string | null;
  terminalWsUrl: string | null;
  services: LabServiceDto[];
}

export interface StopInstanceDto {
  instanceId: number;
  status: 'stopped';
}

export interface TerminateInstanceDto {
  instanceId: number;
  status: 'terminated';
}

export interface ExtendInstanceDto {
  instanceId: number;
  newExpiresAt: string;
  extensionsUsed: number;
  extensionsRemaining: number;
}

export interface SherlockSubmissionResultDto {
  labId: number;
  results: Array<{ questionId: string; passed: boolean }>;
  isPassed: boolean;
  score: number;
}

/** LAB-11 request/SSE payloads. */
export interface AiMentorMessageDto {
  sessionKey: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string; timestamp: string }>;
}

export interface AiMentorSessionDto {
  sessionKey: string;
  contextLessonId: number | null;
  contextLabId: number | null;
  createdAt: string;
  ttlSeconds: number;
  messages: Array<{ role: 'user' | 'assistant'; content: string; timestamp: string }>;
}

export interface VpnConfigDto {
  assignmentId: number;
  vpnId: number;
  serverName: string;
  serverLocation: string | null;
  region: VpnRegion;
  ovpnConfigUrl: string | null;
  assignedAt: string;
  expiresAt: string | null;
}

export interface TrackDto {
  trackId: number;
  trackName: string;
  slug: string;
  description: string | null;
  difficultyId: number;
  difficultyName: string | null;
  categoryId: number | null;
  categoryName: string | null;
  totalLabs: number;
  isActive: boolean;
  isPremium: boolean;
  createdAt: string;
}

export interface TrackContentItemDto {
  trackId: number;
  contentType: TrackContentType;
  contentId: number;
  displayOrder: number;
  required: boolean;
  title: string;
  completed: boolean;
}

export interface TrackDetailDto extends TrackDto {
  totalCourses: number;
  items: TrackContentItemDto[];
}

export interface TrackProgressItemDto {
  trackId: number;
  contentType: TrackContentType;
  contentId: number;
  displayOrder: number;
  required: boolean;
  title: string;
  completed: boolean;
  /** Per-course progress (completed published items / published items). */
  progressPercentage: number;
}

export interface TrackProgressDto {
  trackId: number;
  trackName: string;
  slug: string;
  totalItems: number;
  completedItems: number;
  totalRequired: number | null;
  completedRequired: number;
  progressPercentage: number;
  isCompleted: boolean;
  items: TrackProgressItemDto[];
}

/** Readiness of a lab's stored spec (`parseLabSpec` outcome kind). */
export type LabSpecStatus = 'v3' | 'missing' | 'invalid';

/** Where a lab is used and whether learners have touched it. */
export interface AdminLabUsageDto {
  /** `lessons.lesson_id` of every module item pointing at this lab. */
  itemIds: number[];
  activeInstances: number;
  /** Learners with a LAB_COMPLETED event for this lab. */
  completions: number;
  /** Learners with any LAB_* event for this lab. */
  learnersWithProgress: number;
}

/** Admin labs library row (contracts §6.2). */
export interface AdminLabDto {
  labId: number;
  labName: string;
  slug: string;
  description: string | null;
  difficultyId: number;
  difficultyName: string | null;
  categoryId: number | null;
  categoryName: string | null;
  labType: LabType;
  isActive: boolean;
  isPremium: boolean;
  estimatedHours: number;
  networkDiagramUrl: string | null;
  imageId: number | null;
  imageName: string | null;
  /** Per-lab overrides (null = use the image default). */
  cpuCores: number | null;
  ramMb: number | null;
  hasWalkthrough: boolean;
  specStatus: LabSpecStatus;
  taskCount: number;
  stepCount: number;
  /** `isLabReady`: valid v3 spec AND image set AND image active. */
  ready: boolean;
  usage: AdminLabUsageDto;
  createdAt: string;
  updatedAt: string;
}

/** Admin lab detail: the FULL spec including server-only fields (admin only). */
export interface AdminLabDetailDto extends AdminLabDto {
  /** The stored v3 spec (tasks only, no derived flat steps). */
  spec: LabSpecV3 | null;
  specIssues: LabSpecIssue[];
  walkthroughMd: string | null;
  /**
   * What the learner is paid for the completion: `spec.completionBonus` is the BASE value, scaled by the lab's
   * difficulty multiplier (the same `labCompletionBonus` used for the award and the learner display).
   */
  scoring: { pointsMultiplier: number; completionBonusBase: number | null; completionBonusScaled: number | null };
}

/** Save/update response: the lab plus authoring warnings and the number of live instances the save affects. */
export interface AdminLabSaveDto {
  lab: AdminLabDetailDto;
  warnings: string[];
  liveInstances: number;
}

/** `GET /admin/labs/:labId/export`: `lab` is the seed `lab.json` (contract §7). */
export interface AdminLabExportDto {
  lab: {
    slug: string;
    title: string;
    description: string;
    difficulty: string;
    estimatedHours: number;
    image: string | null;
    cpuCores?: number;
    ramMb?: number;
    spec: LabSpecV3 | null;
  };
  walkthroughMd: string | null;
}

/** Learner walkthrough (`lab-guide.md` from the Labs catalog), markdown stored verbatim. */
export interface LabWalkthroughDto {
  labId: number;
  slug: string;
  markdown: string;
}

/** Admin test-run outcome. `output` (stdout then stderr) is truncated and never persisted. */
export interface AdminTestRunDto {
  passed: boolean;
  reason: 'passed' | 'not_passed' | 'timeout';
  /** Truncated check output (stdout, then stderr). Empty for http checks. */
  output: string;
  exitCode: number | null;
  statusCode: number | null;
  durationMs: number;
  /** Ids of the steps whose `setup` ran in this call, in order (steps without setup commands are omitted). */
  ranSetupFor: string[];
  stepId: string;
  instanceId: number;
  /** True when the environment was (re)provisioned for this call, so `scenario.setup` ran. */
  fresh: boolean;
  terminalWsUrl: string;
  services: LabServiceDto[];
}

/** Admin track row (contracts §6.2). `totalLabs` is computed server side. */
export interface AdminTrackDto {
  trackId: number;
  trackName: string;
  slug: string;
  description: string | null;
  difficultyId: number;
  categoryId: number | null;
  isActive: boolean;
  isPremium: boolean;
  totalLabs: number;
  courseCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminTrackContentDto {
  courseId: number;
  title: string;
  isPublished: boolean;
  displayOrder: number;
  required: boolean;
  moduleCount: number;
  itemCount: number;
}

export interface AdminTrackDetailDto extends AdminTrackDto {
  content: AdminTrackContentDto[];
}

/** Sherlock config payload. `answers` are write-only (never serialized). */
export interface SherlockConfigDto {
  evidenceFileUrl: string | null;
  evidenceFileSize: number | null;
  fileHash: string | null;
  questions: Array<{ id: string; text: string; hint?: string }>;
  answers: Array<{ id: string; answer: string }>;
  requiredCorrectAnswers: number;
}

export interface CreateLabInput {
  labName: string;
  /** Generated from the name (kebab, unique) when omitted. */
  slug?: string;
  description: string | null;
  difficultyId: number;
  categoryId: number | null;
  /** Defaults to `pro_lab`; `sherlock` labs have no image or spec. */
  labType: LabType;
  isPremium: boolean;
  estimatedHours: number;
  networkDiagramUrl: string | null;
  imageId: number | null;
  cpuCores: number | null;
  ramMb: number | null;
  walkthroughMd: string | null;
  sherlockConfig: SherlockConfigDto | null;
  /** Optional initial spec (re-validated with `labSpecV3Schema`). */
  spec?: unknown;
}

export interface UpdateLabInput {
  labName?: string;
  slug?: string;
  description?: string | null;
  difficultyId?: number;
  categoryId?: number | null;
  isPremium?: boolean;
  estimatedHours?: number;
  networkDiagramUrl?: string | null;
  imageId?: number | null;
  cpuCores?: number | null;
  ramMb?: number | null;
  walkthroughMd?: string | null;
  sherlockConfig?: SherlockConfigDto | null;
  /** Replaces the spec (re-validated with `labSpecV3Schema`). */
  spec?: unknown;
}

export interface TrackContentInput {
  contentType: TrackContentType;
  contentId: number;
  displayOrder: number;
  required: boolean;
}

export interface CreateTrackInput {
  trackName: string;
  slug: string;
  description?: string | null;
  difficultyId: number;
  categoryId?: number | null;
  isPremium?: boolean;
}

export interface UpdateTrackInput {
  trackName?: string;
  slug?: string;
  description?: string | null;
  difficultyId?: number;
  categoryId?: number | null;
  isActive?: boolean;
  isPremium?: boolean;
}

/** AI Mentor session shape (Redis-only; never written to SQL). */
export interface AiMentorSession {
  sessionKey: string;
  userId: number;
  contextLessonId: number | null;
  contextLabId: number | null;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  createdAt: string;
  ttlSeconds: number;
}

/** Lab completion event shape consumed by F5 progress injection (§02). */
export interface LabCompletionEvent {
  labId: number;
  instanceId: number | null;
  labType: LabType | null;
  passedAt: string;
  timeTakenSeconds: number | null;
}