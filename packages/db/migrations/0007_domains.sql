CREATE TABLE "domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"instance_id" uuid NOT NULL,
	"hostname" text NOT NULL,
	"status" text DEFAULT 'pending_dns' NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"certificate_state" text DEFAULT 'unknown' NOT NULL,
	"certificate_issuer" text,
	"certificate_not_after" timestamp with time zone,
	"error_message" text,
	"last_checked_at" timestamp with time zone,
	"activated_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "domains_status_check" CHECK ("domains"."status" in ('pending_dns', 'activating', 'active', 'failed', 'removing', 'removed')),
	CONSTRAINT "domains_certificate_state_check" CHECK ("domains"."certificate_state" in ('unknown', 'pending', 'trusted', 'untrusted')),
	CONSTRAINT "domains_hostname_lowercase_check" CHECK ("domains"."hostname" = lower("domains"."hostname"))
);
--> statement-breakpoint
ALTER TABLE "domains" ADD CONSTRAINT "domains_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domains" ADD CONSTRAINT "domains_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domains" ADD CONSTRAINT "domains_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "domains_hostname_in_use_key" ON "domains" USING btree ("hostname") WHERE "domains"."status" <> 'removed';--> statement-breakpoint
CREATE UNIQUE INDEX "domains_one_primary_key" ON "domains" USING btree ("instance_id") WHERE "domains"."is_primary" and "domains"."status" <> 'removed';--> statement-breakpoint
CREATE INDEX "domains_instance_idx" ON "domains" USING btree ("instance_id");