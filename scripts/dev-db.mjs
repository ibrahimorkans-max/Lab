// Starts a persistent local PostgreSQL 16 for development (no Docker needed).
// Data lives in .data/pg. Stop with Ctrl+C.
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const dataDir = resolve('.data/pg');
const port = Number(process.env.DEV_DB_PORT ?? 54329);
// UTF-8 regardless of the OS code page: patient names and templates may be in Urdu or any other script.
const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port, persistent: true, initdbFlags: ['--encoding=UTF8', '--locale=C'] });

if (!existsSync(dataDir)) await pg.initialise();
await pg.start();
try { await pg.createDatabase('lims'); } catch { /* already exists */ }
console.log(`PostgreSQL ready on postgres://postgres:postgres@localhost:${port}/lims`);

const stop = async () => { await pg.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
