ALTER TABLE "provider_connections" ADD COLUMN "details_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_connections" ADD COLUMN "last_error" text;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_connections_account_key" ON "provider_connections" USING btree ("workspace_id","provider_id","provider_account_ref");--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_connection_placement_check" CHECK (("instances"."provider_id" <> 'docker') = ("instances"."provider_connection_id" is not null));--> statement-breakpoint
ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_status_check" CHECK ("provider_connections"."status" in ('valid', 'invalid', 'disconnected'));