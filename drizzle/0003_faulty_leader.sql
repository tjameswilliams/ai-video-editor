CREATE TABLE `transitions` (
	`id` text PRIMARY KEY NOT NULL,
	`track_id` text NOT NULL,
	`clip_a_id` text NOT NULL,
	`clip_b_id` text NOT NULL,
	`type` text DEFAULT 'crossfade' NOT NULL,
	`duration` real DEFAULT 1,
	`easing` text DEFAULT 'linear',
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade
);
