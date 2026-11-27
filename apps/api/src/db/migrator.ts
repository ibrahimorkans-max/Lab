import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

export const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

/**
 * Applies pending SQL migrations as the owner role. Before the first migration it
 * makes sure the RLS-restricted runtime role `lims_app` exists, because the
 * migrations grant privileges to it. Each file runs in its own transaction and
 * an applied file whose content later changes is a hard error.
 */
export async function migrate(ownerUrl: string, appPassword: string, log: (m: string) => void = () => {}) {
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query('select pg_advisory_lock(727001)');
    await client.query(
      `do $$ begin
         if not exists (select 1 from pg_roles where rolname = 'lims_app') then
           execute format('create role lims_app login password %L nosuperuser nobypassrls', ${literal(appPassword)});
         end if;
       end $$`,
    );
    await client.query(`create table if not exists schema_migration (
      name text primary key, checksum text not null, applied_at timestamptz not null default now())`);
    const applied = new Map<string, string>(
      (await client.query('select name, checksum from schema_migration')).rows.map((r) => [r.name, r.checksum]),
    );

    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const prev = applied.get(file);
      if (prev) {
        if (prev !== checksum) throw new Error(`Migration ${file} was changed after it was applied`);
        continue;
      }
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into schema_migration (name, checksum) values ($1, $2)', [file, checksum]);
        await client.query('commit');
        log(`applied ${file}`);
      } catch (e) {
        await client.query('rollback');
        throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.query('select pg_advisory_unlock(727001)').catch(() => {});
    await client.end();
  }
}

function literal(s: string) {
  return `'${s.replace(/'/g, "''")}'`;
}
