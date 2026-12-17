CREATE TABLE `sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_uuid` text NOT NULL,
	`endpoint_node_id` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`endpoint_node_id`) REFERENCES `tree_nodes`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_sessionUuid_unique` ON `sessions` (`session_uuid`);--> statement-breakpoint
CREATE INDEX `sessions_endpoint_node_id_idx` ON `sessions` (`endpoint_node_id`);