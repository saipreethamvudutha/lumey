-- Installs from before this change have a default organization with a company-specific
-- slug (recognised here by its md5). The app looks it up as "default", so rename it in
-- place: ids and data stay the same. New installs start with "default": nothing happens.
UPDATE "organizations" SET "slug" = 'default' WHERE md5("slug") = '115807d08059794ce061f9725de46f7a';
