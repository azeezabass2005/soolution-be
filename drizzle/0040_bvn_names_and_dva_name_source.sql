ALTER TABLE "users" ADD COLUMN "identity_first_name" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "identity_middle_name" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "identity_last_name" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "identity_names_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN "dva_name_source" text;