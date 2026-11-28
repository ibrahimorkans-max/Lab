import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { migrate } from '../src/db/migrator';

export const STATE_FILE = join(__dirname, '..', '..', '..', '.test-db.json');
export const APP_PASSWORD = 'lims_app_test';

/**
 * Starts a throwaway PostgreSQL 16 (embedded-postgres) unless TEST_OWNER_DATABASE_URL
 * points at one (CI uses a service container), then creates a fresh database and
 * applies all migrations.
 */
export default async function globalSetup() {
  let host: string;
  let embedded: unknown = null;

  if (process.env.TEST_OWNER_DATABASE_URL) {
    host = process.env.TEST_OWNER_DATABASE_URL.replace(/\/[^/]*$/, '');
  } else {
    // embedded-postgres is ESM-only; a native import() keeps ts-jest from rewriting it to require().
    const nativeImport = new Function('s', 'return import(s)') as (s: string) => Promise<any>;
    const { default: EmbeddedPostgres } = await nativeImport('embedded-postgres');
    const port = await freePort();
    const pg = new EmbeddedPostgres({
      databaseDir: mkdtempSync(join(tmpdir(), 'lims-pg-')),
      user: 'postgres',
      password: 'postgres',
      port,
      persistent: false,
      onLog: () => {},
      // Patient names and message templates are in any script (Urdu included): UTF-8, whatever the OS code page.
      initdbFlags: ['--encoding=UTF8', '--locale=C'],
    });
    await pg.initialise();
    await pg.start();
    embedded = pg;
    host = `postgres://postgres:postgres@localhost:${port}`;
  }

  const dbName = `lims_test_${Date.now()}`;
  const admin = new Client({ connectionString: `${host}/postgres` });
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  await admin.end();

  const ownerUrl = `${host}/${dbName}`;
  await migrate(ownerUrl, APP_PASSWORD);

  const url = new URL(ownerUrl);
  url.username = 'lims_app';
  url.password = APP_PASSWORD;
  writeFileSync(STATE_FILE, JSON.stringify({ ownerUrl, appUrl: url.toString(), dbName, host }));
  (globalThis as { __EMBEDDED_PG__?: unknown }).__EMBEDDED_PG__ = embedded;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}
