CREATE TABLE `effect_windows` (
	`id` text PRIMARY KEY NOT NULL,
	`clip_id` text,
	`track_id` text,
	`effect` text NOT NULL,
	`start_time` real NOT NULL,
	`end_time` real NOT NULL,
	`transition_in` real DEFAULT 0.5,
	`transition_out` real DEFAULT 0.5,
	`easing` text DEFAULT 'easeInOut',
	`created_at` text NOT NULL,
	`updated_at` text,
	FOREIGN KEY (`clip_id`) REFERENCES `clips`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `effect_windows_clip_idx` ON `effect_windows` (`clip_id`);
--> statement-breakpoint
CREATE INDEX `effect_windows_track_idx` ON `effect_windows` (`track_id`);
