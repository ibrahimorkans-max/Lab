import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Agent, AgentConfig } from './agent';

/**
 * Device Agent entry point:  node dist/main.js [config.json]
 * Runs as a Windows service or systemd unit next to the analyzers (spec INS-001).
 * See agent.example.json for the configuration format.
 */
async function main() {
  const file = resolve(process.argv[2] ?? process.env.AGENT_CONFIG ?? 'agent.json');
  const config = JSON.parse(readFileSync(file, 'utf8')) as AgentConfig;
  const agent = new Agent(config);
  await agent.start();
  console.log(`Device Agent running: ${config.analyzers.length} analyzer(s), ${config.printers?.length ?? 0} printer(s), forwarding to ${config.node.url}`);
  const report = setInterval(() => {
    const s = agent.status();
    const bad = s.analyzers.filter((a) => !a.connected).map((a) => a.code);
    if (s.queued || bad.length || s.last_error) {
      console.log(`queued ${s.queued}, delivered ${s.delivered}${bad.length ? `, disconnected: ${bad.join(', ')}` : ''}${s.last_error ? `, last error: ${s.last_error}` : ''}`);
    }
  }, 60_000);
  const stop = async () => {
    clearInterval(report);
    await agent.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
