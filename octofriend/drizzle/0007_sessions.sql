CREATE TABLE `sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_uuid` text NOT NULL,
	`endpoint_node_id` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`endpoint_node_id`) REFERENCES `tree_nodes`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_sessionUuid_unique` ON `sessions` (`session_uuid`);
--> statement-breakpoint
CREATE INDEX `sessions_endpoint_node_id_idx` ON `sessions` (`endpoint_node_id`);
--> statement-breakpoint
DELETE FROM trees WHERE NOT EXISTS (SELECT 1 FROM tree_nodes WHERE tree_id = trees.id);
--> statement-breakpoint
INSERT INTO sessions (session_uuid, updated_at, endpoint_node_id)
SELECT trees.name, trees.updated_at, (
  SELECT id FROM tree_nodes
  WHERE tree_id = trees.id AND is_leaf = 1
  ORDER BY created_at DESC, id DESC
  LIMIT 1
)
FROM trees;
--> statement-breakpoint
CREATE TABLE `__new_previews` (
	`session_id` text PRIMARY KEY NOT NULL,
	`preview` text,
	`preview_type` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_uuid`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO __new_previews (session_id, preview, preview_type, updated_at)
SELECT previews.session_id, previews.preview, previews.preview_type, previews.updated_at
FROM previews JOIN sessions ON sessions.session_uuid = previews.session_id;
--> statement-breakpoint
DROP TABLE `previews`;
--> statement-breakpoint
ALTER TABLE `__new_previews` RENAME TO `previews`;
--> statement-breakpoint
DROP INDEX `trees_name_unique`;
--> statement-breakpoint
DROP INDEX `trees_cwd_updated_at_idx`;
--> statement-breakpoint
CREATE INDEX `trees_cwd_idx` ON `trees` (`cwd`);
--> statement-breakpoint
ALTER TABLE `trees` DROP COLUMN `name`;
--> statement-breakpoint
ALTER TABLE `trees` DROP COLUMN `updated_at`;
