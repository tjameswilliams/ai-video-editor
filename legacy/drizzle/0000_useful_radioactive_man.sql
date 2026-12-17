CREATE TABLE `chat_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`thinking` text,
	`tool_calls` text,
	`segments` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `clips` (
	`id` text PRIMARY KEY NOT NULL,
	`track_id` text NOT NULL,
	`type` text NOT NULL,
	`file_path` text NOT NULL,
	`file_name` text NOT NULL,
	`duration` real DEFAULT 0,
	`trim_start` real DEFAULT 0,
	`trim_end` real,
	`offset` real DEFAULT 0,
	`order` integer DEFAULT 0,
	`width` integer,
	`height` integer,
	`frame_rate` real,
	`codec` text,
	`thumbnails_path` text,
	`sample_rate` integer,
	`channels` integer,
	`format` text,
	`waveform_data` text,
	`linked_clip_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `markers` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`time` real NOT NULL,
	`name` text DEFAULT 'Marker',
	`color` text DEFAULT '#fbbf24',
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mcp_servers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`command` text NOT NULL,
	`args` text DEFAULT '[]',
	`env` text DEFAULT '{}',
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '',
	`frame_rate` real DEFAULT 30,
	`resolution` text DEFAULT '1920x1080',
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tracks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`order` integer DEFAULT 0,
	`volume` real DEFAULT 1,
	`muted` integer DEFAULT 0,
	`solo` integer DEFAULT 0,
	`locked` integer DEFAULT 0,
	`visible` integer DEFAULT 1,
	`color` text DEFAULT '#3b82f6',
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `undo_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`group_id` text NOT NULL,
	`group_label` text NOT NULL,
	`seq` integer NOT NULL,
	`tool_name` text NOT NULL,
	`source` text NOT NULL,
	`before_state` text NOT NULL,
	`after_state` text NOT NULL,
	`file_backups` text,
	`files_created` text,
	`undone` integer DEFAULT 0,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
