ALTER TABLE `clips` ADD `backdrop_effect` text;--> statement-breakpoint
ALTER TABLE `clips` ADD `backdrop_intensity` real;--> statement-breakpoint
ALTER TABLE `clips` ADD `backdrop_color` text;--> statement-breakpoint
ALTER TABLE `tracks` ADD `backdrop_effect` text DEFAULT 'none';--> statement-breakpoint
ALTER TABLE `tracks` ADD `backdrop_intensity` real DEFAULT 0.5;--> statement-breakpoint
ALTER TABLE `tracks` ADD `backdrop_color` text DEFAULT '#000000';