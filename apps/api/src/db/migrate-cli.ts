import 'dotenv/config';
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { migrate } from './migrator';

loadEnv({ path: resolve(__dirname, '../../../../.env') });

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
const appPassword = process.env.APP_DB_PASSWORD;
if (!ownerUrl || !appPassword) {
  console.error('MIGRATION_DATABASE_URL and APP_DB_PASSWORD must be set');
  process.exit(1);
}
migrate(ownerUrl, appPassword, console.log)
  .then(() => console.log('migrations up to date'))
  .catch((e) => { console.error(e.message); process.exit(1); });
