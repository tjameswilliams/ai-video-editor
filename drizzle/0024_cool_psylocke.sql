CREATE TABLE `component_chat_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`component_hash` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`thinking` text,
	`tool_calls` text,
	`segments` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `ix_component_chat_messages_hash` ON `component_chat_messages` (`component_hash`);