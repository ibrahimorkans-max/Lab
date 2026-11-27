import 'reflect-metadata';
import { createApp } from './bootstrap';
import { loadConfig } from './config/config';

async function main() {
  const config = loadConfig();
  const app = await createApp(config);
  await app.listen(config.port);
  console.log(`LIMS API (${config.deploymentMode} mode) listening on http://localhost:${config.port}/api/v1`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
