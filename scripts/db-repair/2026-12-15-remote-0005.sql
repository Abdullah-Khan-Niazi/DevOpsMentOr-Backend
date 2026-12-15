-- One-time repair for the remote (Aiven) database, written 2026-12-15.
--
-- Why: migration 0005 was edited after an earlier draft of it had already been applied to the remote
-- database by hand, so the draft's objects exist (class_assignments, lessons.slug, quiz_questions.config)
-- but 0005 was never recorded in __drizzle_migrations. `drizzle-kit migrate` then died on
-- `CREATE TABLE class_assignments` ("already exists") and every deploy that runs
-- `npm run db:migrate && npm start` failed.
--
-- What this does: runs only the part of the current 0005 that the remote does not have yet, then records
-- 0005 as applied (same hash and timestamp drizzle would write). 0006 and 0007 are left for the normal
-- migrate step. Nothing is dropped and no row is deleted; the data backfill is INSERT IGNORE.
--
-- Guard: refuses to run unless exactly migrations 0000-0004 are recorded.
-- Run once, against the remote database only, with the mysql client:
--   mysql ... defaultdb < backend/scripts/db-repair/2026-12-15-remote-0005.sql

SET @recorded := (SELECT COUNT(*) FROM `__drizzle_migrations`);
SET @guard := IF(@recorded = 5, 'ok', NULL);
-- Fails with "Column 'guard' cannot be null" when the precondition does not hold.
CREATE TEMPORARY TABLE `_repair_guard` (`guard` varchar(2) NOT NULL PRIMARY KEY);
INSERT INTO `_repair_guard` VALUES (@guard);
DROP TEMPORARY TABLE `_repair_guard`;

ALTER TABLE `quiz_questions` MODIFY COLUMN `question_type` enum('multiple_choice','true_false','fill_blank','multiple_select','bucket_sort','ordering','terminal') NOT NULL DEFAULT 'multiple_choice';

ALTER TABLE `announcement_reads` ADD CONSTRAINT `announcement_reads_announcement_id_fk` FOREIGN KEY (`announcement_id`) REFERENCES `announcements`(`announcement_id`) ON DELETE cascade ON UPDATE no action;

-- ─────────────────────────────────────────────────────────────────────────────
-- CHAOS WAVE 2 (merged into this migration on purpose).
-- Tenancy + hardening DDL that shipped after the first chaos cutdown:
--   * organization_memberships — real per-org roles/status (replaces the
--     single-valued user_settings.org_id pointer as the authorization source)
--   * audit_logs.admin_user_id -> nullable + ON DELETE SET NULL, plus
--     actor_email so the trail survives account deletion
--   * otp_codes.attempts + users.two_factor_pending_secret (auth hardening)
-- Existing deployments that already recorded 0005 apply this section manually
-- (documented in task.md); fresh deployments execute the whole file.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE `organization_memberships` (
	`membership_id` int AUTO_INCREMENT NOT NULL,
	`organization_id` int NOT NULL,
	`user_id` int NOT NULL,
	`role` enum('org_admin','professor','org_student') NOT NULL,
	`status` enum('active','invited','suspended','left') NOT NULL DEFAULT 'active',
	`is_primary` boolean NOT NULL DEFAULT false,
	`joined_at` timestamp NOT NULL DEFAULT (now()),
	`invited_by` int,
	`left_at` timestamp,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `organization_memberships_membership_id` PRIMARY KEY(`membership_id`),
	CONSTRAINT `organization_memberships_org_user_key` UNIQUE(`organization_id`,`user_id`)
);

ALTER TABLE `audit_logs` DROP FOREIGN KEY `audit_logs_admin_user_id_users_user_id_fk`;

ALTER TABLE `audit_logs` MODIFY COLUMN `admin_user_id` int;

ALTER TABLE `audit_logs` ADD `actor_email` varchar(255);

ALTER TABLE `otp_codes` ADD `attempts` int DEFAULT 0 NOT NULL;

ALTER TABLE `users` ADD `two_factor_pending_secret` varchar(255);

ALTER TABLE `organization_memberships` ADD CONSTRAINT `org_memberships_org_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`organization_id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `organization_memberships` ADD CONSTRAINT `org_memberships_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`user_id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `organization_memberships` ADD CONSTRAINT `org_memberships_inviter_fk` FOREIGN KEY (`invited_by`) REFERENCES `users`(`user_id`) ON DELETE set null ON UPDATE no action;

CREATE INDEX `idx_om_user_status` ON `organization_memberships` (`user_id`,`status`);

CREATE INDEX `idx_om_org_role` ON `organization_memberships` (`organization_id`,`status`,`role`);

ALTER TABLE `audit_logs` ADD CONSTRAINT `audit_logs_admin_user_id_users_user_id_fk` FOREIGN KEY (`admin_user_id`) REFERENCES `users`(`user_id`) ON DELETE set null ON UPDATE no action;

-- CHAOS WAVE 3: OTP codes stored as HMAC digests (column widened to 64).
ALTER TABLE `otp_codes` MODIFY COLUMN `code` varchar(64) NOT NULL;

-- CHAOS WAVE 4: legacy enum taxonomy retired (skills, lab types, team roles,
-- track/season content, points sources, payment methods).
ALTER TABLE `labs` MODIFY COLUMN `lab_type` enum('pro_lab','sherlock','vip_lab') NOT NULL;

ALTER TABLE `payment_methods` MODIFY COLUMN `method_type` enum('credit_card','paypal','enterprise_invoice') NOT NULL;

ALTER TABLE `points_history` MODIFY COLUMN `source_type` enum('lab_complete','course_complete','achievement','daily_bonus','admin_adjustment','penalty') NOT NULL;

ALTER TABLE `season_content` MODIFY COLUMN `content_type` enum('lab') NOT NULL;

ALTER TABLE `skills` MODIFY COLUMN `category` enum('cloud','containers','automation','observability','scripting','networking','security','platform','governance') NOT NULL;

ALTER TABLE `team_members` MODIFY COLUMN `role` enum('member','captain','co_captain') NOT NULL DEFAULT 'member';

ALTER TABLE `track_content` MODIFY COLUMN `content_type` enum('lab','course') NOT NULL;

-- ─────────────────────────────────────────────────────────────────────────────
-- CHAOS DATA BACKFILL: migrate legacy single-org scope pointers and class
-- rosters into organization_memberships. Safe on fresh volumes (empty tables)
-- and idempotent via INSERT IGNORE + the (organization_id, user_id) unique key.
-- ─────────────────────────────────────────────────────────────────────────────
INSERT IGNORE INTO `organization_memberships` (`organization_id`, `user_id`, `role`, `status`, `joined_at`)
SELECT CAST(us.setting_value AS UNSIGNED), us.user_id,
       CASE
         WHEN MAX(r.role_name = 'org_admin') = 1 THEN 'org_admin'
         WHEN MAX(r.role_name = 'professor') = 1 THEN 'professor'
         ELSE 'org_student'
       END,
       'active', MIN(u.created_at)
  FROM `user_settings` us
  JOIN `users` u ON u.user_id = us.user_id
  LEFT JOIN `user_roles` ur ON ur.user_id = us.user_id
  LEFT JOIN `roles` r ON r.role_id = ur.role_id
       AND r.role_name IN ('org_admin', 'professor', 'org_student')
 WHERE us.setting_key = 'org_id'
   AND JSON_VALID(us.setting_value)
 GROUP BY us.user_id, us.setting_value;

INSERT IGNORE INTO `organization_memberships` (`organization_id`, `user_id`, `role`, `status`, `joined_at`)
SELECT t.organization_id, tm.user_id,
       CASE WHEN tm.role IN ('captain', 'co_captain') THEN 'professor' ELSE 'org_student' END,
       'active', MIN(tm.joined_at)
  FROM `team_members` tm
  JOIN `teams` t ON t.team_id = tm.team_id
 WHERE tm.is_active = 1
   AND t.organization_id IS NOT NULL
   AND t.slug <> '__org_invites__'
 GROUP BY t.organization_id, tm.user_id, tm.role;

-- CHAOS WAVE 5: module item spine (lab/quiz items) + terminal quiz questions.
ALTER TABLE `lessons` MODIFY COLUMN `content_type` enum('text','video','interactive','lab','quiz') NOT NULL DEFAULT 'text';

ALTER TABLE `lessons` ADD `lab_id` int;

ALTER TABLE `lessons` ADD `quiz_id` int;

ALTER TABLE `lessons` ADD CONSTRAINT `lessons_lab_id_labs_lab_id_fk` FOREIGN KEY (`lab_id`) REFERENCES `labs`(`lab_id`) ON DELETE set null ON UPDATE no action;

ALTER TABLE `lessons` ADD CONSTRAINT `lessons_quiz_id_quizzes_quiz_id_fk` FOREIGN KEY (`quiz_id`) REFERENCES `quizzes`(`quiz_id`) ON DELETE cascade ON UPDATE no action;

CREATE INDEX `idx_lessons_lab` ON `lessons` (`lab_id`);

CREATE INDEX `idx_lessons_quiz` ON `lessons` (`quiz_id`);

INSERT INTO `__drizzle_migrations` (`hash`, `created_at`) VALUES ('0b8b0212935d5f0c950530b93f63303921a6113dce3fd73ba260f6f417f3cd68', 1793646710680);
