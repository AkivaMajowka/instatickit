ALTER TABLE "hosts" ADD COLUMN "inventory_json" jsonb;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "inventory_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "instances" ADD COLUMN "drift_state" text DEFAULT 'unchecked' NOT NULL;--> statement-breakpoint
ALTER TABLE "instances" ADD COLUMN "drift_detail" text;--> statement-breakpoint
ALTER TABLE "instances" ADD COLUMN "drift_problems" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "instances" ADD COLUMN "observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_drift_state_check" CHECK ("instances"."drift_state" in ('unchecked', 'in_sync', 'drifted', 'unreachable'));