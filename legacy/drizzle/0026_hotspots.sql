CREATE TABLE `hotspots` (
	`id` text PRIMARY KEY NOT NULL,
	`clip_id` text NOT NULL,
	`time` real NOT NULL,
	`target_x` real NOT NULL,
	`target_y` real NOT NULL,
	`kind` text DEFAULT 'click' NOT NULL,
	`scale` real DEFAULT 2.3,
	`pre_roll` real DEFAULT 0.5,
	`hold_after` real DEFAULT 1.5,
	`transition_in` real DEFAULT 0.3,
	`transition_out` real DEFAULT 0.55,
	`easing` text DEFAULT 'easeInOut',
	`enabled` integer DEFAULT 1,
	`label` text DEFAULT '',
	`order` integer DEFAULT 0,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`clip_id`) REFERENCES `clips`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ix_hotspots_clip` ON `hotspots` (`clip_id`);--> statement-breakpoint
ALTER TABLE `clip_zooms` ADD `source_hotspot_ids` text;