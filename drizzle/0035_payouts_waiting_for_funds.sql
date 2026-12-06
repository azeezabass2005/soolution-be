UPDATE "transactions" AS t
SET "status" = 'waiting_for_funds'
WHERE t."status" = 'awaiting_approval'
  AND EXISTS (
    SELECT 1 FROM "payout_holds" AS h
    WHERE h."transaction_id" = t."id"
      AND h."status" IN ('pending', 'approving')
      AND h."payload"->>'waitingFor' = 'liquidity'
  );
