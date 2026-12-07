CREATE TABLE "account_name_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"current_name" text NOT NULL,
	"requested_name" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "receive_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"provider" text NOT NULL,
	"provider_account_id" text NOT NULL,
	"account_number" text NOT NULL,
	"account_name" text NOT NULL,
	"bank_name" text,
	"status" text DEFAULT 'active' NOT NULL,
	"replaced_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "feature_grants" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "account_name_requests" ADD CONSTRAINT "account_name_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_name_requests" ADD CONSTRAINT "account_name_requests_account_id_receive_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."receive_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_name_requests" ADD CONSTRAINT "account_name_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receive_accounts" ADD CONSTRAINT "receive_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "account_name_requests_pending_key" ON "account_name_requests" USING btree ("account_id") WHERE "account_name_requests"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "account_name_requests_status_idx" ON "account_name_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "receive_accounts_provider_account_key" ON "receive_accounts" USING btree ("provider","provider_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receive_accounts_active_key" ON "receive_accounts" USING btree ("user_id","currency") WHERE "receive_accounts"."status" = 'active';