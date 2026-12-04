CREATE TABLE "known_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"currency" text NOT NULL,
	"kind" text NOT NULL,
	"account_number" text NOT NULL,
	"network" text,
	"account_name" text NOT NULL,
	"transaction_id" uuid,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "known_accounts_number_key" ON "known_accounts" USING btree ("currency","kind","account_number");