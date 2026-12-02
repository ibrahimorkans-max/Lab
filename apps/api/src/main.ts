import 'reflect-metadata';
import { createApp } from './bootstrap';
import { loadConfig } from './config/config';
import { startAgentGateway } from './instruments/agent-gateway';

async function main() {
  const config = loadConfig();
  const app = await createApp(config);
  await app.listen(config.port);
  console.log(`LIMS API (${config.deploymentMode} mode) listening on http://localhost:${config.port}/api/v1`);
  if (config.deploymentMode === 'node' && config.agentTlsPort && config.nodeIdentity) {
    const g = await startAgentGateway(app, { port: config.agentTlsPort, dir: config.agentCaDir!, hosts: config.agentTlsHosts });
    console.log(`Device Agent port (mutual TLS) on https://0.0.0.0:${g.port}, CA fingerprint ${g.ca.fingerprint}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
