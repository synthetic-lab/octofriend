ALTER TABLE `trees` ADD `head_node_id` integer;
--> statement-breakpoint
UPDATE `trees`
SET `head_node_id` = (
  SELECT `id`
  FROM `tree_nodes`
  WHERE `tree_nodes`.`tree_id` = `trees`.`id`
    AND `tree_nodes`.`is_leaf` = 1
  ORDER BY `created_at` DESC, `id` DESC
  LIMIT 1
);
