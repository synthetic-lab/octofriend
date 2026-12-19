PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_previews` (
	`session_id` text PRIMARY KEY NOT NULL,
	`preview` text,
	`preview_type` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_uuid`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_previews`("session_id", "preview", "preview_type", "updated_at") SELECT "session_id", "preview", "preview_type", "updated_at" FROM `previews`;--> statement-breakpoint
DROP TABLE `previews`;--> statement-breakpoint
ALTER TABLE `__new_previews` RENAME TO `previews`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX `trees_name_unique`;--> statement-breakpoint
DROP INDEX `trees_cwd_updated_at_idx`;--> statement-breakpoint
CREATE INDEX `trees_cwd_idx` ON `trees` (`cwd`);--> statement-breakpoint
ALTER TABLE `trees` DROP COLUMN `name`;--> statement-breakpoint
ALTER TABLE `trees` DROP COLUMN `updated_at`;