CREATE TABLE "studio_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hostname" text NOT NULL,
	"status" text DEFAULT 'activating' NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"certificate_state" text DEFAULT 'unknown' NOT NULL,
	"certificate_issuer" text,
	"certificate_not_after" timestamp with time zone,
	"error_message" text,
	"last_checked_at" timestamp with time zone,
	"activated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_domains_status_check" CHECK ("studio_domains"."status" in ('pending_dns', 'activating', 'active', 'failed', 'removing', 'removed')),
	CONSTRAINT "studio_domains_certificate_state_check" CHECK ("studio_domains"."certificate_state" in ('unknown', 'pending', 'trusted', 'untrusted')),
	CONSTRAINT "studio_domains_hostname_lowercase_check" CHECK ("studio_domains"."hostname" = lower("studio_domains"."hostname"))
);
--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "studio_hostname" text;--> statement-breakpoint
CREATE UNIQUE INDEX "studio_domains_hostname_in_use_key" ON "studio_domains" USING btree ("hostname") WHERE "studio_domains"."status" <> 'removed';--> statement-breakpoint
CREATE UNIQUE INDEX "studio_domains_one_primary_key" ON "studio_domains" USING btree ("is_primary") WHERE "studio_domains"."is_primary" and "studio_domains"."status" <> 'removed';