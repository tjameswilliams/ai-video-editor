ALTER TABLE tracks ADD `chroma_key_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `chroma_key_color` text DEFAULT '#00ff00';
--> statement-breakpoint
ALTER TABLE tracks ADD `chroma_key_similarity` real DEFAULT 0.3;
--> statement-breakpoint
ALTER TABLE tracks ADD `chroma_key_blend` real DEFAULT 0.05;
--> statement-breakpoint
ALTER TABLE tracks ADD `chromatic_aberration` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `chromatic_aberration_angle` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `vhs_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `vhs_grain` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE tracks ADD `vhs_bleed` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE tracks ADD `vhs_tracking` real DEFAULT 0.3;
--> statement-breakpoint
ALTER TABLE tracks ADD `crt_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `crt_intensity` real DEFAULT 0.6;
--> statement-breakpoint
ALTER TABLE tracks ADD `crt_tint` real DEFAULT 0.8;
