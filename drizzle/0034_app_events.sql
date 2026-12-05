CREATE TABLE "app_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"level" text NOT NULL,
	"message" text NOT NULL,
	"provider" text,
	"transaction_id" uuid,
	"reference" text,
	"context" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "app_events_created_idx" ON "app_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "app_events_transaction_idx" ON "app_events" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "app_events_reference_idx" ON "app_events" USING btree ("reference");