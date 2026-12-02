-- The product is now InstaticKit: its own domains and the host column that marks the
-- server it runs on lose the old "studio" name. Data stays as it is.
ALTER TABLE "studio_domains" RENAME TO "instatickit_domains";--> statement-breakpoint
ALTER TABLE "instatickit_domains" RENAME CONSTRAINT "studio_domains_pkey" TO "instatickit_domains_pkey";--> statement-breakpoint
ALTER TABLE "instatickit_domains" RENAME CONSTRAINT "studio_domains_status_check" TO "instatickit_domains_status_check";--> statement-breakpoint
ALTER TABLE "instatickit_domains" RENAME CONSTRAINT "studio_domains_certificate_state_check" TO "instatickit_domains_certificate_state_check";--> statement-breakpoint
ALTER TABLE "instatickit_domains" RENAME CONSTRAINT "studio_domains_hostname_lowercase_check" TO "instatickit_domains_hostname_lowercase_check";--> statement-breakpoint
ALTER INDEX "studio_domains_hostname_in_use_key" RENAME TO "instatickit_domains_hostname_in_use_key";--> statement-breakpoint
ALTER INDEX "studio_domains_one_primary_key" RENAME TO "instatickit_domains_one_primary_key";--> statement-breakpoint
ALTER TABLE "hosts" RENAME COLUMN "studio_hostname" TO "instatickit_hostname";
