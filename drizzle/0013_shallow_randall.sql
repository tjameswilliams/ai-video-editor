ALTER TABLE `clips` ADD `chroma_key_enabled` integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE `clips` ADD `chroma_key_color` text DEFAULT '#00ff00';--> statement-breakpoint
ALTER TABLE `clips` ADD `chroma_key_similarity` real DEFAULT 0.3;--> statement-breakpoint
ALTER TABLE `clips` ADD `chroma_key_blend` real DEFAULT 0.05;