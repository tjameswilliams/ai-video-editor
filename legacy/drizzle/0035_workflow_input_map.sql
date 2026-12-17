ALTER TABLE workflows ADD input_map text;
--> statement-breakpoint
ALTER TABLE workflows ADD map_status text DEFAULT 'none';
--> statement-breakpoint
CREATE TABLE `workflow_map_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`workflow_id` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`draft_map` text DEFAULT '{}' NOT NULL,
	`messages` text DEFAULT '[]' NOT NULL,
	`trigger` text DEFAULT 'manual' NOT NULL,
	`opening_context` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflows`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ix_wf_map_sessions_workflow` ON `workflow_map_sessions` (`workflow_id`);
