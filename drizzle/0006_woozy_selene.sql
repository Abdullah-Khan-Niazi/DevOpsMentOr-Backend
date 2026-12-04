ALTER TABLE `users` ADD `google_id` varchar(64);--> statement-breakpoint
ALTER TABLE `users` ADD `github_id` varchar(64);--> statement-breakpoint
ALTER TABLE `users` ADD CONSTRAINT `users_google_id_key` UNIQUE(`google_id`);--> statement-breakpoint
ALTER TABLE `users` ADD CONSTRAINT `users_github_id_key` UNIQUE(`github_id`);