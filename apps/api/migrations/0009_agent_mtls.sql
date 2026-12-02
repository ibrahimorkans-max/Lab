-- INS-001: Device Agents authenticate to the Branch Node with a client
-- certificate (mutual TLS) instead of a bearer token. The node runs its own small
-- certificate authority; an agent enrols once with a one-time code, sending a
-- certificate request for a key it generated itself (the key never leaves the
-- agent's computer). The node keeps only the code's hash and the issued
-- certificate's fingerprint.

alter table agent alter column secret_hash drop not null;
alter table agent add column enrollment_hash bytea;
alter table agent add column enrollment_expires_at timestamptz;
alter table agent add column cert_fingerprint text unique;
alter table agent add column cert_serial text;
alter table agent add column cert_not_after timestamptz;
alter table agent add column hostname text;

-- Agents enrolled with the old bearer tokens stop working: they must enrol again.
update agent set secret_hash = null, status = 'revoked' where cert_fingerprint is null and status = 'active';

-- A client certificate names only itself; this finds its agent, and nothing else.
create or replace function app_agent_by_fingerprint(p_fingerprint text) returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = public as $$
  select tenant_id, id from agent where cert_fingerprint = p_fingerprint
$$;
revoke all on function app_agent_by_fingerprint(text) from public;
grant execute on function app_agent_by_fingerprint(text) to lims_app;
