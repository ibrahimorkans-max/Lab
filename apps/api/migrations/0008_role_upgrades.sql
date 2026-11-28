-- Permissions added by a release reach the built-in roles of labs that already
-- exist. A lab owner can only grant what they hold, so without this step nobody
-- in an existing lab could ever be given the new permissions.
--
-- Runs on the cloud and on every Branch Node (each migrates its own database),
-- so both keep the same role rows. Only roles created from the templates are
-- touched; roles a lab made itself are left as they are.

update role set permissions = array(select distinct unnest(permissions || array['notification:read', 'notification:manage']) order by 1)
 where is_template and name in ('Laboratory Owner', 'Laboratory Administrator');

update role set permissions = array(select distinct unnest(permissions || array['notification:read']) order by 1)
 where is_template and name = 'Branch Manager';
