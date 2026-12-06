CREATE TABLE "money_moves" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mode" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'due' NOT NULL,
	"plan" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"transaction_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"executed" jsonb,
	"done_at" timestamp with time zone,
	"done_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"ngn_per" numeric NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "money_moves" ADD CONSTRAINT "money_moves_done_by_users_id_fk" FOREIGN KEY ("done_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "money_moves_created_idx" ON "money_moves" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "rate_samples_key_at_idx" ON "rate_samples" USING btree ("key","at");