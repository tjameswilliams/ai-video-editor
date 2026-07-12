CREATE TABLE `project_styleguides` (
	`project_id` text NOT NULL,
	`styleguide_id` text NOT NULL,
	`attached_at` text NOT NULL,
	PRIMARY KEY(`project_id`, `styleguide_id`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`styleguide_id`) REFERENCES `styleguides`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `styleguide_animations` (
	`id` text PRIMARY KEY NOT NULL,
	`styleguide_id` text NOT NULL,
	`component_hash` text NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '',
	`brief` text NOT NULL,
	`default_duration_seconds` real DEFAULT 3,
	`preview_path` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`styleguide_id`) REFERENCES `styleguides`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `styleguide_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`styleguide_id` text NOT NULL,
	`file_path` text NOT NULL,
	`file_name` text NOT NULL,
	`mime_type` text,
	`file_size` integer,
	`role` text NOT NULL,
	`label` text DEFAULT '',
	`order` integer DEFAULT 0,
	`created_at` text NOT NULL,
	FOREIGN KEY (`styleguide_id`) REFERENCES `styleguides`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `styleguide_chat_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`styleguide_id` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`thinking` text,
	`tool_calls` text,
	`segments` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`styleguide_id`) REFERENCES `styleguides`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `styleguides` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '',
	`markdown` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
