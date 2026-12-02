-- Railway and Render site deletion left the site's domains active, so their hostnames stayed
-- reserved (domains_hostname_in_use_key) by a site that no longer exists. Release them.
UPDATE "domains" SET "status" = 'removed', "is_primary" = false
WHERE "status" <> 'removed'
  AND "instance_id" IN (SELECT "id" FROM "instances" WHERE "desired_state" = 'deleted');
