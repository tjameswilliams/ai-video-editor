CREATE TABLE `annotation_suggestions` (
	`id` text PRIMARY KEY NOT NULL,
	`clip_id` text NOT NULL,
	`time` real NOT NULL,
	`target_hash` text NOT NULL,
	`target_description` text NOT NULL,
	`x` real NOT NULL,
	`y` real NOT NULL,
	`width` real NOT NULL,
	`height` real NOT NULL,
	`confidence` text NOT NULL,
	`reasoning` text DEFAULT '',
	`created_at` text NOT NULL
);
