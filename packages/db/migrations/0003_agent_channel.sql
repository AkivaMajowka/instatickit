CREATE TABLE "agent_request_nonces" (
	"host_id" uuid NOT NULL,
	"nonce" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_request_nonces_host_id_nonce_pk" PRIMARY KEY("host_id","nonce")
);
--> statement-breakpoint
ALTER TABLE "agent_commands" ADD COLUMN "timeout_ms" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_commands" ADD COLUMN "not_after" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_commands" ADD COLUMN "error_retryable" boolean;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "last_preflight_json" jsonb;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "last_preflight_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_request_nonces" ADD CONSTRAINT "agent_request_nonces_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_request_nonces_expires_idx" ON "agent_request_nonces" USING btree ("expires_at");