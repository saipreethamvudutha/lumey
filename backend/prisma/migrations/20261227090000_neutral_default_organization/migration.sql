-- The default organization was created with a company-specific slug. The app now
-- looks it up as "default", so rename it in place: ids and data stay the same.
-- The display name changes only on a new install, where nobody uses it yet.
UPDATE "organizations" o SET "name" = 'My organization'
WHERE o."slug" = 'exargen' AND o."name" = 'Exargen'
  AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u."organizationId" = o."id");

UPDATE "organizations" SET "slug" = 'default' WHERE "slug" = 'exargen';
