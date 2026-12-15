/**
 * Starter gamification catalog (achievements, badges, one season).
 *
 * Shared by `scripts/seed.ts` (direct, idempotent upserts) and by any operator
 * who wants to push the same catalog through the admin API
 * (`POST /admin/achievements`, `POST /admin/badges`, `POST /admin/seasons`).
 *
 * Only trigger types the engines really evaluate are used:
 *   achievements: lesson_completions, quiz_pass_count, lab_completions,
 *                 streak_days, points_balance, course_completions
 *   badges:       achievement_unlock, lab_complete, points_threshold, course_complete
 *
 * Badge `pointsRequired` is the XP CREDITED when the badge is awarded (see
 * BadgeAwardEngine.awardBadge), not a requirement. It stays 0 here so each
 * milestone pays out once, through its achievement.
 */

export type AchievementTrigger =
  | 'lesson_completions'
  | 'quiz_pass_count'
  | 'lab_completions'
  | 'streak_days'
  | 'points_balance'
  | 'course_completions';

export interface AchievementSeed {
  name: string;
  description: string;
  pointsAwarded: number;
  triggerType: AchievementTrigger;
  triggerValue: Record<string, unknown>;
}

export const achievementSeeds: readonly AchievementSeed[] = [
  {
    name: 'First Steps',
    description: 'Finish your first lesson. Every pipeline starts with one commit.',
    pointsAwarded: 10,
    triggerType: 'lesson_completions',
    triggerValue: { count: 1 },
  },
  {
    name: 'Quiz Rookie',
    description: 'Pass your first quiz.',
    pointsAwarded: 15,
    triggerType: 'quiz_pass_count',
    triggerValue: { count: 1 },
  },
  {
    name: 'Quiz Regular',
    description: 'Pass 5 different quizzes.',
    pointsAwarded: 40,
    triggerType: 'quiz_pass_count',
    triggerValue: { count: 5 },
  },
  {
    name: 'Lab Runner',
    description: 'Complete your first hands-on lab.',
    pointsAwarded: 25,
    triggerType: 'lab_completions',
    triggerValue: { count: 1 },
  },
  {
    name: 'Lab Finisher',
    description: 'Complete 5 different labs.',
    pointsAwarded: 75,
    triggerType: 'lab_completions',
    triggerValue: { count: 5 },
  },
  {
    name: 'On a Roll',
    description: 'Learn 3 days in a row.',
    pointsAwarded: 15,
    triggerType: 'streak_days',
    triggerValue: { count: 3 },
  },
  {
    name: 'Week Warrior',
    description: 'Keep a 7-day learning streak.',
    pointsAwarded: 50,
    triggerType: 'streak_days',
    triggerValue: { count: 7 },
  },
  {
    name: 'Century Club',
    description: 'Reach a balance of 100 XP.',
    pointsAwarded: 10,
    triggerType: 'points_balance',
    triggerValue: { balance: 100 },
  },
  {
    name: 'Five Hundred Club',
    description: 'Reach a balance of 500 XP.',
    pointsAwarded: 25,
    triggerType: 'points_balance',
    triggerValue: { balance: 500 },
  },
  {
    name: 'Course Complete',
    description: 'Finish every lesson, quiz and lab in a course.',
    pointsAwarded: 100,
    triggerType: 'course_completions',
    triggerValue: { count: 1 },
  },
];

export type BadgeTier = 'bronze' | 'silver' | 'gold' | 'platinum' | 'diamond' | 'special';

export type BadgeCriteriaSeed =
  /** Resolved to `{ achievementId }` by name at apply time (never hardcode ids). */
  | { triggerType: 'achievement_unlock'; achievementName: string }
  | { triggerType: 'lab_complete'; triggerValue: { count: number } }
  | { triggerType: 'points_threshold'; triggerValue: { points: number } }
  /** No courseId: any completed course earns it. */
  | { triggerType: 'course_complete'; triggerValue: Record<string, never> };

export interface BadgeSeed {
  badgeName: string;
  slug: string;
  description: string;
  badgeType: BadgeTier;
  pointsRequired: 0;
  criteria: BadgeCriteriaSeed;
}

export const badgeSeeds: readonly BadgeSeed[] = [
  {
    badgeName: 'First Spark',
    slug: 'first-spark',
    description: 'Finished your first lesson.',
    badgeType: 'bronze',
    pointsRequired: 0,
    criteria: { triggerType: 'achievement_unlock', achievementName: 'First Steps' },
  },
  {
    badgeName: 'Quiz Whiz',
    slug: 'quiz-whiz',
    description: 'Passed your first quiz.',
    badgeType: 'bronze',
    pointsRequired: 0,
    criteria: { triggerType: 'achievement_unlock', achievementName: 'Quiz Rookie' },
  },
  {
    badgeName: 'Terminal Tamer',
    slug: 'terminal-tamer',
    description: 'Completed 3 labs in a real terminal.',
    badgeType: 'silver',
    pointsRequired: 0,
    criteria: { triggerType: 'lab_complete', triggerValue: { count: 3 } },
  },
  {
    badgeName: 'Streak Keeper',
    slug: 'streak-keeper',
    description: 'Kept a 7-day learning streak.',
    badgeType: 'silver',
    pointsRequired: 0,
    criteria: { triggerType: 'achievement_unlock', achievementName: 'Week Warrior' },
  },
  {
    badgeName: 'XP Collector',
    slug: 'xp-collector',
    description: 'Collected 100 XP.',
    badgeType: 'bronze',
    pointsRequired: 0,
    criteria: { triggerType: 'points_threshold', triggerValue: { points: 100 } },
  },
  {
    badgeName: 'XP Hoarder',
    slug: 'xp-hoarder',
    description: 'Collected 500 XP.',
    badgeType: 'silver',
    pointsRequired: 0,
    criteria: { triggerType: 'points_threshold', triggerValue: { points: 500 } },
  },
  {
    badgeName: 'Lab Master',
    slug: 'lab-master',
    description: 'Completed 10 labs.',
    badgeType: 'gold',
    pointsRequired: 0,
    criteria: { triggerType: 'lab_complete', triggerValue: { count: 10 } },
  },
  {
    badgeName: 'Course Graduate',
    slug: 'course-graduate',
    description: 'Completed a full course.',
    badgeType: 'gold',
    pointsRequired: 0,
    criteria: { triggerType: 'course_complete', triggerValue: {} },
  },
];

export interface SeasonSeed {
  seasonName: string;
  seasonNumber: number;
  description: string;
  startDate: string;
  endDate: string;
  isActive: boolean;
}

/** One long-running launch season so the Leaderboard Season tab has data to show. */
export const seasonSeeds: readonly SeasonSeed[] = [
  {
    seasonName: 'Launch',
    seasonNumber: 1,
    description: 'The first DevOps Mentor season. Every XP you earn counts.',
    startDate: '2026-01-01',
    endDate: '2027-12-31',
    isActive: true,
  },
];
