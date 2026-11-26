DROP INDEX "operations_claim_idx";--> statement-breakpoint
ALTER TABLE "operation_steps" ADD COLUMN "error_message" text;--> statement-breakpoint
ALTER TABLE "operations" ADD COLUMN "attempt_limit" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "operations" ADD COLUMN "run_after" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "operations_lease_idx" ON "operations" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "operations_claim_idx" ON "operations" USING btree ("status","run_after");