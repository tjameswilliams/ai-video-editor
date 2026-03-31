CREATE TABLE `scene_descriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`track_id` text NOT NULL,
	`clip_id` text NOT NULL,
	`time` real NOT NULL,
	`frame_file_path` text NOT NULL,
	`description` text DEFAULT '',
	`tags` text DEFAULT '[]',
	`created_at` text NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade
);
