CREATE TABLE `sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`tree_id` integer NOT NULL,
	`endpoint_node_id` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`tree_id`) REFERENCES `trees`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`endpoint_node_id`,`tree_id`) REFERENCES `tree_nodes`(`id`,`tree_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_name_unique` ON `sessions` (`name`);
--> statement-breakpoint
CREATE INDEX `sessions_tree_id_idx` ON `sessions` (`tree_id`);
--> statement-breakpoint
CREATE INDEX `sessions_endpoint_node_id_idx` ON `sessions` (`endpoint_node_id`);
--> statement-breakpoint
INSERT INTO sessions (name, tree_id, updated_at, endpoint_node_id)
SELECT trees.name, trees.id, trees.updated_at, (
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
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_previews`("session_id", "preview", "preview_type", "updated_at") SELECT "session_id", "preview", "preview_type", "updated_at" FROM `previews`;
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
--> statement-breakpoint
-- Deleting the root clears every session endpoint in that tree.
CREATE TRIGGER tree_nodes_clear_root_endpoint
BEFORE DELETE ON tree_nodes
WHEN OLD.parent_id IS NULL
BEGIN
  UPDATE sessions SET endpoint_node_id = NULL WHERE tree_id = OLD.tree_id;
END;
--> statement-breakpoint
-- Deleting a branch moves endpoints on that branch back to its parent.
CREATE TRIGGER tree_nodes_rewind_session_endpoints
BEFORE DELETE ON tree_nodes
WHEN EXISTS (SELECT 1 FROM tree_nodes WHERE id = OLD.parent_id)
BEGIN
  UPDATE sessions SET endpoint_node_id = OLD.parent_id
  WHERE endpoint_node_id IN (
    WITH RECURSIVE subtree(id) AS (
      SELECT OLD.id
      UNION ALL
      SELECT n.id FROM tree_nodes n JOIN subtree ON n.parent_id = subtree.id
      WHERE n.tree_id = OLD.tree_id
    )
    SELECT id FROM subtree
  );
END;
