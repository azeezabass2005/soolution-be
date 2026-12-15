CREATE TABLE "ghana_account_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"website" text,
	"social_handle" text,
	"products" text NOT NULL,
	"industry" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ghana_account_requests" ADD CONSTRAINT "ghana_account_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ghana_account_requests" ADD CONSTRAINT "ghana_account_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ghana_account_requests_pending_key" ON "ghana_account_requests" USING btree ("user_id") WHERE "ghana_account_requests"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "ghana_account_requests_status_idx" ON "ghana_account_requests" USING btree ("status","created_at");