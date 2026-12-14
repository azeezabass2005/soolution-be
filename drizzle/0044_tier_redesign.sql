CREATE TABLE "tier_upgrade_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"from_tier" smallint NOT NULL,
	"to_tier" smallint NOT NULL,
	"reason" text,
	"social_handle" text,
	"website" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "platform_settings" DROP CONSTRAINT "platform_settings_limits_check";--> statement-breakpoint
ALTER TABLE "platform_settings" ALTER COLUMN "tier2_daily_limit_ngn" SET DEFAULT 10000000;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "tier3_daily_limit_ngn" numeric DEFAULT 15000000 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "business_daily_limit_ngn" numeric DEFAULT 150000000 NOT NULL;--> statement-breakpoint
ALTER TABLE "tier_upgrade_requests" ADD CONSTRAINT "tier_upgrade_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tier_upgrade_requests_status_idx" ON "tier_upgrade_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "tier_upgrade_requests_user_idx" ON "tier_upgrade_requests" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tier_upgrade_requests_one_pending" ON "tier_upgrade_requests" USING btree ("user_id") WHERE "tier_upgrade_requests"."status" = 'pending';--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_limits_check" CHECK ("platform_settings"."tier1_daily_limit_ngn" >= 0 and "platform_settings"."tier2_daily_limit_ngn" >= 0 and "platform_settings"."tier3_daily_limit_ngn" >= 0 and "platform_settings"."business_daily_limit_ngn" >= 0);--> statement-breakpoint
-- Tier redesign: 1–3 are individual tiers, 4 Business, 5 Institution.
-- The business limit carries over the old Tier 2 limit; the new Tier 2 starts at ₦10m (Tier 3 ₦15m by the column default).
UPDATE "platform_settings" SET "business_daily_limit_ngn" = "tier2_daily_limit_ngn";--> statement-breakpoint
-- Applications: business Tier 2 → Business, Tier 3 (and pre-tier KYB) → Institution; individual ones are Tier 2
UPDATE "kyc_applications" SET "tier" = CASE WHEN "tier" = 2 THEN 4 ELSE 5 END WHERE "type" = 'business';--> statement-breakpoint
UPDATE "kyc_applications" SET "tier" = 2 WHERE "type" = 'individual' AND "tier" < 2;--> statement-breakpoint
UPDATE "kyc_applications" SET "archive" = (
	SELECT jsonb_agg(CASE WHEN e->>'type' = 'business' THEN jsonb_set(e, '{tier}', to_jsonb(CASE WHEN (e->>'tier')::int = 2 THEN 4 ELSE 5 END)) ELSE e END)
	FROM jsonb_array_elements("archive") e
) WHERE "archive" IS NOT NULL AND jsonb_typeof("archive") = 'array' AND jsonb_array_length("archive") > 0;--> statement-breakpoint
-- Users: old Tier 3 → Institution; old Tier 2 with an approved business application → Business
UPDATE "users" SET "tier" = 5 WHERE "tier" = 3;--> statement-breakpoint
UPDATE "users" u SET "tier" = 4 WHERE u."tier" = 2 AND EXISTS (
	SELECT 1 FROM "kyc_applications" k WHERE k."user_id" = u."id" AND k."type" = 'business' AND k."status" = 'approved'
);--> statement-breakpoint
UPDATE "user_tier_history" h SET "tier" = CASE WHEN h."tier" = 2 THEN 4 ELSE 5 END
	FROM "users" u WHERE u."id" = h."user_id" AND u."tier" IN (4, 5) AND h."tier" IN (2, 3);--> statement-breakpoint
-- Everyone else on old Tier 2 is now an individual on Tier 2; they keep the limit they had
UPDATE "users" SET "daily_limit_override_ngn" = COALESCE((SELECT "business_daily_limit_ngn" FROM "platform_settings" LIMIT 1), 150000000)
	WHERE "tier" = 2 AND "daily_limit_override_ngn" IS NULL;--> statement-breakpoint
UPDATE "platform_settings" SET "tier2_daily_limit_ngn" = 10000000;
