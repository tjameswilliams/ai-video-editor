CREATE TABLE `plugin_configs` (
	`id` text PRIMARY KEY NOT NULL,
	`plugin_id` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workflows` (
	`id` text PRIMARY KEY NOT NULL,
	`plugin_id` text DEFAULT 'comfyui' NOT NULL,
	`name` text NOT NULL,
	`workflow_type` text NOT NULL,
	`workflow_json` text,
	`prompt_node_id` text,
	`output_node_id` text,
	`image_input_node_id` text,
	`default_cfg` real,
	`postfix` text DEFAULT '',
	`is_default` integer DEFAULT 0,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
