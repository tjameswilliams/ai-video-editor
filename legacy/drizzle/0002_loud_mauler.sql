CREATE TABLE `transcription_embeddings` (
	`id` text PRIMARY KEY NOT NULL,
	`track_id` text NOT NULL,
	`segment_ids` text NOT NULL,
	`start_time` real NOT NULL,
	`end_time` real NOT NULL,
	`text` text NOT NULL,
	`embedding` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `transcriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`track_id` text NOT NULL,
	`start_time` real NOT NULL,
	`end_time` real NOT NULL,
	`text` text NOT NULL,
	`confidence` real DEFAULT 1,
	`speaker` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade
);
