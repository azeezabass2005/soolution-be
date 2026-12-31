ALTER TABLE "wallet_transactions" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
-- Earlier entries: a deposit was final when it was recorded; anything else when it was last changed (closest we have)
UPDATE "wallet_transactions" SET "completed_at" = CASE WHEN "type" = 'funding' THEN "created_at" ELSE "updated_at" END WHERE "status" IN ('successful', 'failed', 'reversed') AND "completed_at" IS NULL;
