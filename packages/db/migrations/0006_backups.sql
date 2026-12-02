CREATE TABLE "backups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"instance_id" uuid NOT NULL,
	"host_id" uuid,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"status" text DEFAULT 'creating' NOT NULL,
	"storage" text DEFAULT 'host_volume' NOT NULL,
	"location" text,
	"size_bytes" bigint,
	"sha256" text,
	"instatic_version" text NOT NULL,
	"image_digest" text,
	"key_fingerprint" text NOT NULL,
	"operation_id" uuid,
	"requested_by" uuid,
	"error_message" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "backups_status_check" CHECK ("backups"."status" in ('creating', 'available', 'failed', 'deleted')),
	CONSTRAINT "backups_trigger_check" CHECK ("backups"."trigger" in ('manual', 'pre_restore')),
	CONSTRAINT "backups_storage_check" CHECK ("backups"."storage" in ('host_volume')),
	CONSTRAINT "backups_sha256_check" CHECK ("backups"."sha256" is null or "backups"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "instances" DROP CONSTRAINT "instances_status_check";--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_operation_id_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backups_instance_created_idx" ON "backups" USING btree ("instance_id","created_at");--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_status_check" CHECK ("instances"."status" in ('draft', 'provisioning', 'awaiting_setup', 'running', 'degraded', 'stopped', 'updating', 'restoring', 'deleting', 'failed', 'unknown'));