CREATE TABLE `clip_zooms` (
	`id` text PRIMARY KEY NOT NULL,
	`clip_id` text NOT NULL,
	`start_time` real NOT NULL,
	`end_time` real NOT NULL,
	`transition_in` real DEFAULT 0.4,
	`transition_out` real DEFAULT 0.4,
	`target_x` real DEFAULT 50,
	`target_y` real DEFAULT 50,
	`scale` real DEFAULT 2,
	`easing` text DEFAULT 'easeInOut',
	`order` integer DEFAULT 0,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`clip_id`) REFERENCES `clips`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ix_clip_zooms_clip` ON `clip_zooms` (`clip_id`);