CREATE TABLE "treasury_days" (
	"day" text PRIMARY KEY NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "treasury_move_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"move_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"amount" numeric NOT NULL,
	"currency" text NOT NULL,
	"source_amount" numeric NOT NULL,
	"unit_rate_ngn" numeric NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "treasury_moves" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reference" text NOT NULL,
	"flow" text NOT NULL,
	"mode" text DEFAULT 'record' NOT NULL,
	"purpose" text NOT NULL,
	"status" text NOT NULL,
	"occurred_on" text NOT NULL,
	"source_currency" text NOT NULL,
	"destination_currency" text NOT NULL,
	"amount_sent" numeric NOT NULL,
	"amount_landed" numeric NOT NULL,
	"usdt_local" numeric,
	"usdt_ngn" numeric,
	"ngn_per_unit" numeric,
	"charges_ngn" numeric DEFAULT 0 NOT NULL,
	"selected_total" numeric DEFAULT 0 NOT NULL,
	"transaction_count" integer DEFAULT 0 NOT NULL,
	"note" text,
	"payout" jsonb,
	"created_by" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transaction_details" ADD COLUMN "provider_usd_rate" numeric;--> statement-breakpoint
ALTER TABLE "treasury_days" ADD CONSTRAINT "treasury_days_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treasury_move_items" ADD CONSTRAINT "treasury_move_items_move_id_treasury_moves_id_fk" FOREIGN KEY ("move_id") REFERENCES "public"."treasury_moves"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treasury_moves" ADD CONSTRAINT "treasury_moves_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treasury_moves" ADD CONSTRAINT "treasury_moves_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "treasury_move_items_transaction_key" ON "treasury_move_items" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "treasury_move_items_move_idx" ON "treasury_move_items" USING btree ("move_id");--> statement-breakpoint
CREATE UNIQUE INDEX "treasury_moves_reference_key" ON "treasury_moves" USING btree ("reference");--> statement-breakpoint
CREATE INDEX "treasury_moves_day_idx" ON "treasury_moves" USING btree ("occurred_on");--> statement-breakpoint
CREATE INDEX "treasury_moves_status_idx" ON "treasury_moves" USING btree ("status");