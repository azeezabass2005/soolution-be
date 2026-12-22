-- One-time links are gone: every link takes payments until its owner turns it off or deletes it.
-- Links already paid once start working again.
UPDATE "payment_links" SET "usage" = 'reusable' WHERE "usage" <> 'reusable';
