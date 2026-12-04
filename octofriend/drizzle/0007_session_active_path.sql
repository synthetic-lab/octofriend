ALTER TABLE `trees` ADD `active_path_node_id` integer;
--> statement-breakpoint
UPDATE `trees`
SET `active_path_node_id` = (
  SELECT `id`
  FROM `tree_nodes`
  WHERE `tree_nodes`.`tree_id` = `trees`.`id`
    AND `tree_nodes`.`is_leaf` = 1
  ORDER BY `created_at` DESC, `id` DESC
  LIMIT 1
);
--> statement-breakpoint
CREATE TRIGGER `tree_nodes_advance_active_path`
AFTER INSERT ON `tree_nodes`
BEGIN
  UPDATE `trees` SET `active_path_node_id` = NEW.`id` WHERE `id` = NEW.`tree_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `tree_nodes_rewind_active_path_after_delete`
AFTER DELETE ON `tree_nodes`
WHEN OLD.`parent_id` IS NULL OR EXISTS (SELECT 1 FROM `tree_nodes` WHERE `id` = OLD.`parent_id`)
BEGIN
  UPDATE `trees` SET `active_path_node_id` = OLD.`parent_id` WHERE `id` = OLD.`tree_id`;
END;
