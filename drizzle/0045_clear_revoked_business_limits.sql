-- Accounts moved back down from a business tier kept the business daily limit the
-- tier redesign gave old Tier 2 accounts as a personal limit. Clear it for anyone now
-- on Tier 1 or below with exactly that limit, and for Tier 2 and 3 accounts whose
-- upgrade an admin revoked, so their tier's own limit applies.
UPDATE "users" u SET "daily_limit_override_ngn" = NULL
	WHERE u."daily_limit_override_ngn" IS NOT NULL
	AND u."tier" <= 3
	AND u."daily_limit_override_ngn" = (SELECT "business_daily_limit_ngn" FROM "platform_settings" LIMIT 1)
	AND (
		u."tier" <= 1
		OR EXISTS (
			SELECT 1 FROM "user_tier_history" h
			WHERE h."user_id" = u."id"
			AND h."reason" LIKE 'Upgrade revoked by admin%'
		)
	);
