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
DELETE FROM previews WHERE NOT EXISTS (
  SELECT 1 FROM sessions WHERE session_uuid = previews.session_id
);
