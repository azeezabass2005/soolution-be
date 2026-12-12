ALTER TABLE "fx_conversions" ADD COLUMN "held_ngn" numeric;--> statement-breakpoint
ALTER TABLE "fx_conversions" ADD COLUMN "held_wallet_id" uuid;--> statement-breakpoint
ALTER TABLE "fx_conversions" ADD COLUMN "hold_released_at" timestamp with time zone;