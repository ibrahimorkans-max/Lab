import { config as loadEnv } from 'dotenv';
import { dirname, resolve } from 'node:path';
import { loadNodeIdentity, NodeIdentity } from '../sync/node-identity';

loadEnv({ path: resolve(__dirname, '../../../../.env') });

export interface AppConfig {
  databaseUrl: string;
  deploymentMode: 'cloud' | 'node';
  /** Id this process writes audit and change events under. On a node, its registered id. */
  nodeId: string;
  port: number;
  jwtAccessSecret: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  /** Node mode: credentials from registration. Absent until the node is registered. */
  nodeIdentity?: NodeIdentity;
  /** Node mode: background sync tick in ms. 0 disables the loop (tests drive sync by hand). */
  syncIntervalMs: number;
  /** Node mode: how long users may keep working without the node reaching the cloud (SYN-030, max 7 days). */
  offlineCredentialHours: number;
  /** Chromium or Edge executable for PDF reports; found automatically when unset. */
  chromiumPath?: string;
  /** Cloud mode: notification worker tick in ms (NTF-002/004). 0 or unset disables it (tests drive it by hand). */
  notifyIntervalMs?: number;
  /** Address patients use to reach the cloud (portal and report links). */
  publicUrl?: string;
  /** Node mode: TLS port for Device Agents (mutual TLS, INS-001). 0 turns it off. */
  agentTlsPort?: number;
  /** Node mode: where the agent CA and the node's server certificate are kept. */
  agentCaDir?: string;
  /** Node mode: extra host names or addresses for the agent port's certificate. */
  agentTlsHosts?: string[];
}

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`Missing required environment variable ${k}`);
    return v;
  };
  const mode = env.DEPLOYMENT_MODE ?? 'cloud';
  if (mode !== 'cloud' && mode !== 'node') throw new Error('DEPLOYMENT_MODE must be cloud or node');
  const secret = need('JWT_ACCESS_SECRET');
  if (secret.length < 32) throw new Error('JWT_ACCESS_SECRET must be at least 32 characters');

  const identity = mode === 'node' ? loadNodeIdentity(env.NODE_IDENTITY_FILE ?? defaultIdentityFile()) : undefined;
  return {
    databaseUrl: need('DATABASE_URL'),
    deploymentMode: mode,
    nodeId: identity?.node_id ?? need('NODE_ID'),
    port: Number(env.PORT ?? 3000),
    jwtAccessSecret: secret,
    accessTokenTtlSeconds: Number(env.ACCESS_TOKEN_TTL_SECONDS ?? 900),
    refreshTokenTtlDays: Number(env.REFRESH_TOKEN_TTL_DAYS ?? 30),
    nodeIdentity: identity,
    syncIntervalMs: Number(env.SYNC_INTERVAL_MS ?? 5000),
    offlineCredentialHours: Math.min(Number(env.OFFLINE_CREDENTIAL_HOURS ?? 72), 168),
    chromiumPath: env.CHROMIUM_PATH || undefined,
    notifyIntervalMs: Number(env.NOTIFY_INTERVAL_MS ?? 10_000),
    publicUrl: env.PUBLIC_URL || undefined,
    agentTlsPort: Number(env.AGENT_TLS_PORT ?? 8443),
    agentCaDir: env.AGENT_CA_DIR || resolve(dirname(env.NODE_IDENTITY_FILE ?? defaultIdentityFile()), 'agent-ca'),
    agentTlsHosts: (env.AGENT_TLS_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
  };
}

export const defaultIdentityFile = () => resolve(__dirname, '../../../../.data/node-identity.json');
