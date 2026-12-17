ALTER TABLE clips ADD `cc_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `cc_exposure` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `cc_contrast` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `cc_saturation` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `cc_temperature` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `cc_tint` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `cc_vignette` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `look_preset` text DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE clips ADD `look_strength` real DEFAULT 1;
--> statement-breakpoint
ALTER TABLE clips ADD `region_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `region_mode` text DEFAULT 'pixelate';
--> statement-breakpoint
ALTER TABLE clips ADD `region_x` real DEFAULT 35;
--> statement-breakpoint
ALTER TABLE clips ADD `region_y` real DEFAULT 35;
--> statement-breakpoint
ALTER TABLE clips ADD `region_width` real DEFAULT 30;
--> statement-breakpoint
ALTER TABLE clips ADD `region_height` real DEFAULT 30;
--> statement-breakpoint
ALTER TABLE clips ADD `region_amount` real DEFAULT 0.6;
--> statement-breakpoint
ALTER TABLE clips ADD `glitch_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `glitch_amount` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE clips ADD `glitch_blocks` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE clips ADD `film_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `film_sepia` real DEFAULT 0.7;
--> statement-breakpoint
ALTER TABLE clips ADD `film_scratches` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE clips ADD `film_flicker` real DEFAULT 0.4;
--> statement-breakpoint
ALTER TABLE clips ADD `film_jitter` real DEFAULT 0.3;
--> statement-breakpoint
ALTER TABLE clips ADD `duotone_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `duotone_shadow` text DEFAULT '#1a1446';
--> statement-breakpoint
ALTER TABLE clips ADD `duotone_highlight` text DEFAULT '#ff6b35';
--> statement-breakpoint
ALTER TABLE clips ADD `posterize_levels` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `halftone_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `halftone_size` real DEFAULT 0.3;
--> statement-breakpoint
ALTER TABLE clips ADD `motion_shake` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `motion_shake_speed` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE clips ADD `motion_pulse` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE clips ADD `motion_pulse_rate` real DEFAULT 2;
--> statement-breakpoint
ALTER TABLE clips ADD `letterbox_ratio` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `cc_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `cc_exposure` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `cc_contrast` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `cc_saturation` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `cc_temperature` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `cc_tint` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `cc_vignette` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `look_preset` text DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE tracks ADD `look_strength` real DEFAULT 1;
--> statement-breakpoint
ALTER TABLE tracks ADD `region_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `region_mode` text DEFAULT 'pixelate';
--> statement-breakpoint
ALTER TABLE tracks ADD `region_x` real DEFAULT 35;
--> statement-breakpoint
ALTER TABLE tracks ADD `region_y` real DEFAULT 35;
--> statement-breakpoint
ALTER TABLE tracks ADD `region_width` real DEFAULT 30;
--> statement-breakpoint
ALTER TABLE tracks ADD `region_height` real DEFAULT 30;
--> statement-breakpoint
ALTER TABLE tracks ADD `region_amount` real DEFAULT 0.6;
--> statement-breakpoint
ALTER TABLE tracks ADD `glitch_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `glitch_amount` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE tracks ADD `glitch_blocks` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE tracks ADD `film_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `film_sepia` real DEFAULT 0.7;
--> statement-breakpoint
ALTER TABLE tracks ADD `film_scratches` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE tracks ADD `film_flicker` real DEFAULT 0.4;
--> statement-breakpoint
ALTER TABLE tracks ADD `film_jitter` real DEFAULT 0.3;
--> statement-breakpoint
ALTER TABLE tracks ADD `duotone_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `duotone_shadow` text DEFAULT '#1a1446';
--> statement-breakpoint
ALTER TABLE tracks ADD `duotone_highlight` text DEFAULT '#ff6b35';
--> statement-breakpoint
ALTER TABLE tracks ADD `posterize_levels` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `halftone_enabled` integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `halftone_size` real DEFAULT 0.3;
--> statement-breakpoint
ALTER TABLE tracks ADD `motion_shake` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `motion_shake_speed` real DEFAULT 0.5;
--> statement-breakpoint
ALTER TABLE tracks ADD `motion_pulse` real DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracks ADD `motion_pulse_rate` real DEFAULT 2;
--> statement-breakpoint
ALTER TABLE tracks ADD `letterbox_ratio` real DEFAULT 0;
