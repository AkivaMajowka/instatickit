DROP INDEX "instances_workspace_hostname_key";--> statement-breakpoint
DROP INDEX "projects_workspace_slug_key";--> statement-breakpoint
CREATE UNIQUE INDEX "instances_workspace_hostname_key" ON "instances" USING btree ("workspace_id","hostname") WHERE "instances"."desired_state" <> 'deleted';--> statement-breakpoint
CREATE UNIQUE INDEX "projects_workspace_slug_key" ON "projects" USING btree ("workspace_id","slug") WHERE "projects"."deleted_at" is null;