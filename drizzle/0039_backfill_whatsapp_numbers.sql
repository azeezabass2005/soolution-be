-- Until now sign-up asked only for a WhatsApp number, stored as the phone number
UPDATE "users" SET "whatsapp_number" = "phone_number" WHERE "whatsapp_number" IS NULL AND "phone_number" IS NOT NULL;
