ALTER TABLE `clips` ADD `speed` real DEFAULT 1;--> statement-breakpoint
ALTER TABLE `clips` ADD `preserve_pitch` integer DEFAULT 1;--> statement-breakpoint
ALTER TABLE `clips` ADD `fade_in` real DEFAULT 0;--> statement-breakpoint
ALTER TABLE `clips` ADD `fade_out` real DEFAULT 0;