CREATE TABLE "treasury_change_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"move_id" uuid,
	"payload" jsonb NOT NULL,
	"reason" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "treasury_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric NOT NULL,
	"currency" text NOT NULL,
	"to_currency" text,
	"to_amount" numeric,
	"destination" text,
	"provider_reference" text,
	"status" text DEFAULT 'submitted' NOT NULL,
	"note" text,
	"move_id" uuid,
	"paired_by" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "treasury_moves" ADD COLUMN "float_amount" numeric;--> statement-breakpoint
ALTER TABLE "treasury_moves" ADD COLUMN "replaces_move_id" uuid;--> statement-breakpoint
ALTER TABLE "treasury_change_requests" ADD CONSTRAINT "treasury_change_requests_move_id_treasury_moves_id_fk" FOREIGN KEY ("move_id") REFERENCES "public"."treasury_moves"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treasury_change_requests" ADD CONSTRAINT "treasury_change_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treasury_change_requests" ADD CONSTRAINT "treasury_change_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treasury_transfers" ADD CONSTRAINT "treasury_transfers_move_id_treasury_moves_id_fk" FOREIGN KEY ("move_id") REFERENCES "public"."treasury_moves"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treasury_transfers" ADD CONSTRAINT "treasury_transfers_paired_by_users_id_fk" FOREIGN KEY ("paired_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treasury_transfers" ADD CONSTRAINT "treasury_transfers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "treasury_change_requests_status_idx" ON "treasury_change_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "treasury_transfers_created_idx" ON "treasury_transfers" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "treasury_transfers_move_idx" ON "treasury_transfers" USING btree ("move_id");