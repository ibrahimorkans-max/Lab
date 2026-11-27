import { existsSync, readFileSync, rmSync } from 'node:fs';
import { Client } from 'pg';
import { STATE_FILE } from './global-setup';

export default async function globalTeardown() {
  const embedded = (globalThis as { __EMBEDDED_PG__?: { stop(): Promise<void> } }).__EMBEDDED_PG__;
  if (embedded) {
    await embedded.stop();
  } else if (existsSync(STATE_FILE)) {
    const { host, dbName } = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    const admin = new Client({ connectionString: `${host}/postgres` });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  }
  rmSync(STATE_FILE, { force: true });
}
