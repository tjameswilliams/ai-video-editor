ALTER TABLE `clip_zooms` ADD `track_path` text;
--> statement-breakpoint
ALTER TABLE `clip_zooms` ADD `track_fill` real;
--> statement-breakpoint
ALTER TABLE `clip_zooms` ADD `track_smoothing` real DEFAULT 0.1;
