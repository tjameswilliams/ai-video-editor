CREATE TABLE `asset_embeddings` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`text` text NOT NULL,
	`embedding` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `assets` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`type` text NOT NULL,
	`file_path` text NOT NULL,
	`file_name` text NOT NULL,
	`prompt` text,
	`negative_prompt` text,
	`seed` integer,
	`workflow_id` text,
	`workflow_name` text,
	`generation_tool` text NOT NULL,
	`generation_params` text,
	`source_asset_ids` text,
	`source_clip_id` text,
	`duration` real,
	`width` integer,
	`height` integer,
	`file_size` integer,
	`tags` text DEFAULT '[]',
	`favorite` integer DEFAULT 0,
	`on_timeline` integer DEFAULT 0,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
