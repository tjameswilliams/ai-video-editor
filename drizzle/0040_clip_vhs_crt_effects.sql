ALTER TABLE clips ADD `vhs_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `vhs_grain` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE clips ADD `vhs_bleed` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE clips ADD `vhs_tracking` real DEFAULT 0.3;
--> statement-breakpoint
ALTER TABLE clips ADD `crt_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `crt_intensity` real DEFAULT 0.6;
--> statement-breakpoint
ALTER TABLE clips ADD `crt_tint` real DEFAULT 0.8;
