ALTER TABLE workflows ADD `usage_notes` text;
--> statement-breakpoint
ALTER TABLE workflows ADD `prompt_guide` text;
--> statement-breakpoint
ALTER TABLE workflows ADD `skill_status` text DEFAULT 'none' NOT NULL;
--> statement-breakpoint
ALTER TABLE workflows ADD `skill_sources` text;
--> statement-breakpoint
ALTER TABLE workflows ADD `skill_error` text;
--> statement-breakpoint
ALTER TABLE workflows ADD `skill_updated_at` text;
--> statement-breakpoint
ALTER TABLE mcp_servers ADD `role` text;
