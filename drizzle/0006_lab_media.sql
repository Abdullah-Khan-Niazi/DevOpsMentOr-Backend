CREATE TABLE `content_resources` (
	`resource_id` int AUTO_INCREMENT NOT NULL,
	`owner_type` enum('course','module','lab') NOT NULL,
	`owner_id` int NOT NULL,
	`file_id` int NOT NULL,
	`role` enum('deck','video','attachment') NOT NULL,
	`title` varchar(255),
	`sort_order` int NOT NULL DEFAULT 0,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `content_resources_resource_id` PRIMARY KEY(`resource_id`),
	CONSTRAINT `content_resources_owner_file_key` UNIQUE(`owner_type`,`owner_id`,`file_id`)
);
--> statement-breakpoint
CREATE TABLE `lab_images` (
	`image_id` int AUTO_INCREMENT NOT NULL,
	`name` varchar(100) NOT NULL,
	`reference` varchar(255) NOT NULL,
	`toolchain` varchar(50) NOT NULL,
	`description` text,
	`shell_user` enum('student','root') NOT NULL DEFAULT 'student',
	`exposed_ports` json,
	`requires_sysbox` boolean NOT NULL DEFAULT false,
	`default_cpu` int NOT NULL DEFAULT 1,
	`default_ram_mb` int NOT NULL DEFAULT 1024,
	`is_active` boolean NOT NULL DEFAULT true,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `lab_images_image_id` PRIMARY KEY(`image_id`),
	CONSTRAINT `lab_images_name_key` UNIQUE(`name`),
	CONSTRAINT `lab_images_reference_key` UNIQUE(`reference`)
);
--> statement-breakpoint
ALTER TABLE `labs` ADD `image_id` int;--> statement-breakpoint
ALTER TABLE `labs` ADD `cpu_cores` int;--> statement-breakpoint
ALTER TABLE `labs` ADD `ram_mb` int;--> statement-breakpoint
ALTER TABLE `labs` ADD `walkthrough_md` longtext;--> statement-breakpoint
ALTER TABLE `content_resources` ADD CONSTRAINT `content_resources_file_id_files_file_id_fk` FOREIGN KEY (`file_id`) REFERENCES `files`(`file_id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `idx_content_resources_owner` ON `content_resources` (`owner_type`,`owner_id`,`role`);--> statement-breakpoint
CREATE INDEX `idx_content_resources_file` ON `content_resources` (`file_id`);--> statement-breakpoint
ALTER TABLE `labs` ADD CONSTRAINT `labs_image_id_lab_images_image_id_fk` FOREIGN KEY (`image_id`) REFERENCES `lab_images`(`image_id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `idx_labs_image` ON `labs` (`image_id`);