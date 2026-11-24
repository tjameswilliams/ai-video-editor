ALTER TABLE clips ADD `compression_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `compression_amount` real DEFAULT 0.6;
--> statement-breakpoint
ALTER TABLE clips ADD `compression_block_size` real DEFAULT 0.4;
--> statement-breakpoint
ALTER TABLE tracks ADD `compression_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `compression_amount` real DEFAULT 0.6;
--> statement-breakpoint
ALTER TABLE tracks ADD `compression_block_size` real DEFAULT 0.4;
