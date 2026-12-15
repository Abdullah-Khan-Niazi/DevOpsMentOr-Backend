CREATE TABLE `plans` (
	`plan_id` int AUTO_INCREMENT NOT NULL,
	`plan_type` enum('free','premium','enterprise','student') NOT NULL,
	`display_name` varchar(100) NOT NULL,
	`description` varchar(255),
	`monthly_price_usd` decimal(10,2) NOT NULL DEFAULT '0.00',
	`annual_price_usd` decimal(10,2) NOT NULL DEFAULT '0.00',
	`seat_limit` int NOT NULL DEFAULT 0,
	`lab_ttl_hours` int NOT NULL DEFAULT 2,
	`premium_labs_access` boolean NOT NULL DEFAULT false,
	`premium_courses_access` boolean NOT NULL DEFAULT false,
	`lab_extension_allowed` boolean NOT NULL DEFAULT false,
	`ai_mentor_access` boolean NOT NULL DEFAULT true,
	`certificates_included` boolean NOT NULL DEFAULT false,
	`downloadable_resources` boolean NOT NULL DEFAULT false,
	`priority_support` boolean NOT NULL DEFAULT false,
	`stripe_price_id_monthly` varchar(255),
	`stripe_price_id_annual` varchar(255),
	`is_active` boolean NOT NULL DEFAULT true,
	`is_public` boolean NOT NULL DEFAULT true,
	`sort_order` int NOT NULL DEFAULT 0,
	`updated_by` int,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `plans_plan_id` PRIMARY KEY(`plan_id`),
	CONSTRAINT `uq_plans_type` UNIQUE(`plan_type`)
);
--> statement-breakpoint
ALTER TABLE `plans` ADD CONSTRAINT `plans_updated_by_users_user_id_fk` FOREIGN KEY (`updated_by`) REFERENCES `users`(`user_id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `idx_plans_sort` ON `plans` (`sort_order`);--> statement-breakpoint
-- Seed: the four tiers that were the hardcoded catalog in plan.service.ts (same prices, seats, lab lifetimes and flags).
INSERT INTO `plans` (`plan_type`, `display_name`, `description`, `monthly_price_usd`, `annual_price_usd`, `seat_limit`, `lab_ttl_hours`, `premium_labs_access`, `premium_courses_access`, `lab_extension_allowed`, `ai_mentor_access`, `certificates_included`, `downloadable_resources`, `priority_support`, `is_active`, `is_public`, `sort_order`) VALUES
('free', 'Free', 'Start learning with real labs and the AI mentor.', 0.00, 0.00, 0, 2, false, false, false, true, false, false, false, true, true, 0),
('premium', 'DevOps Mentor Premium', 'Premium courses and labs, longer lab sessions, certificates and downloads.', 19.00, 190.00, 10, 4, true, true, true, true, true, true, false, true, true, 1),
('student', 'Student', 'Everything in Premium at the student rate.', 9.00, 90.00, 50, 4, true, true, true, true, true, true, false, true, true, 2),
('enterprise', 'Enterprise', 'For organizations: seats, the longest lab sessions and priority support.', 99.00, 990.00, 100, 8, true, true, true, true, true, true, true, true, true, 3);
