import { existsSync } from 'node:fs';
import { defaultIdentityFile } from '../config/config';
import { saveNodeIdentity } from './node-identity';
import { registerNode } from './register';

/**
 * Registers this Branch Node with the cloud:
 *   npm run node:register -- --cloud https://lims.example.com --token <enrollment token>
 * Writes the identity file (NODE_IDENTITY_FILE, default .data/node-identity.json).
 * Restart the API afterwards so it picks up the identity.
 */
async function main() {
  const args = process.argv.slice(2);
  const get = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const cloud = get('--cloud') ?? process.env.CLOUD_URL;
  const token = get('--token') ?? process.env.ENROLLMENT_TOKEN;
  const file = process.env.NODE_IDENTITY_FILE ?? defaultIdentityFile();
  if (!cloud || !token) {
    console.error('Usage: node:register --cloud <url> --token <enrollment token>');
    process.exit(2);
  }
  if (existsSync(file) && !args.includes('--force')) {
    console.error(`${file} already exists. This node is registered. Use --force to register it again.`);
    process.exit(1);
  }
  const identity = await registerNode(cloud, token);
  saveNodeIdentity(file, identity);
  console.log(`Registered node ${identity.node_id} for branch ${identity.branch_id}. Identity written to ${file}.`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
