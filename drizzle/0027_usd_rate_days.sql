CREATE TABLE "usd_rate_days" (
	"day" text PRIMARY KEY NOT NULL,
	"ngn_per_usd" numeric NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
