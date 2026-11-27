import { generateKeyPairSync, KeyObject, createPrivateKey } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** What a Branch Node knows about itself after registration. Stored outside the database. */
export interface NodeIdentity {
  node_id: string;
  tenant_id: string;
  branch_id: string;
  cloud_url: string;
  /** Shared secret for the `Authorization: Node …` header. */
  secret: string;
  /** Ed25519 private key (PKCS#8 PEM) used to sign every pushed event. */
  private_key_pem: string;
}

export function loadNodeIdentity(file: string): NodeIdentity | undefined {
  if (!existsSync(file)) return undefined;
  const id = JSON.parse(readFileSync(file, 'utf8')) as NodeIdentity;
  for (const k of ['node_id', 'tenant_id', 'branch_id', 'cloud_url', 'secret', 'private_key_pem'] as const) {
    if (!id[k]) throw new Error(`Node identity file ${file} is missing ${k}`);
  }
  return id;
}

export function saveNodeIdentity(file: string, identity: NodeIdentity) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(identity, null, 2), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows: ACLs are set by the installer */
  }
}

export function newSigningKeyPair(): { privateKeyPem: string; publicKeyDer: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyDer: publicKey.export({ type: 'spki', format: 'der' }),
  };
}

const keyCache = new Map<string, KeyObject>();
export const privateKeyOf = (identity: NodeIdentity): KeyObject => {
  let k = keyCache.get(identity.node_id);
  if (!k) keyCache.set(identity.node_id, (k = createPrivateKey(identity.private_key_pem)));
  return k;
};
