import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { AgentCa } from '../src/instruments/agent-ca';
import { startAgentGateway } from '../src/instruments/agent-gateway';
import { Client } from 'pg';
import { createApp } from '../src/bootstrap';
import { migrate } from '../src/db/migrator';
import { NodeIdentity } from '../src/sync/node-identity';
import { registerNode } from '../src/sync/register';
import { SyncWorkerService } from '../src/sync/sync-worker.service';
import { APP_PASSWORD } from './global-setup';
import { api, bearer, db, Lab, PASSWORD, testConfig } from './harness';

let dbCounter = 0;

/** A fresh, migrated database on the test server, e.g. for a Branch Node. */
export async function createDatabase(prefix: string): Promise<{ appUrl: string; ownerUrl: string }> {
  const owner = new URL(db().ownerUrl);
  const name = `${prefix}_${process.pid}_${Date.now() % 1e6}_${++dbCounter}`;
  owner.pathname = '/postgres';
  const admin = new Client({ connectionString: owner.toString() });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  owner.pathname = `/${name}`;
  await migrate(owner.toString(), APP_PASSWORD);
  const app = new URL(owner.toString());
  app.username = 'lims_app';
  app.password = APP_PASSWORD;
  return { appUrl: app.toString(), ownerUrl: owner.toString() };
}

export const cloudUrl = (cloud: INestApplication) => {
  const addr = cloud.getHttpServer().address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
};

/** Enrols a node for the lab's first branch in the cloud and registers it, like the installer does. */
export async function enrollNode(cloud: INestApplication, lab: Lab, name = 'Branch server', branchId = lab.branchId): Promise<NodeIdentity> {
  await api(cloud).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
  const res = await api(cloud).post('/api/v1/sync/nodes').set(bearer(lab.token)).send({ branch_id: branchId, name }).expect(201);
  return registerNode(cloudUrl(cloud), res.body.enrollment_token);
}

export interface NodeHandle {
  app: INestApplication;
  worker: SyncWorkerService;
  identity: NodeIdentity;
  databaseUrl: string;
  /** The agent gateway's port, when started. */
  agentPort?: number;
  agentCa?: AgentCa;
}

/** Starts a Branch Node app on its own database. */
export async function startNode(identity: NodeIdentity, databaseUrl: string, opts: { agentGateway?: boolean } = {}): Promise<NodeHandle> {
  const app = await createApp(
    { ...testConfig(), databaseUrl, deploymentMode: 'node', nodeId: identity.node_id, nodeIdentity: identity, syncIntervalMs: 0 },
    { quiet: true },
  );
  await app.listen(0, '127.0.0.1');
  // The Device Agents' mutual-TLS port, with a CA of its own in a temporary folder.
  const gateway = opts.agentGateway ? await startAgentGateway(app, { port: 0, host: '127.0.0.1', dir: mkdtempSync(join(tmpdir(), 'agent-ca-')) }) : undefined;
  // Nest wraps the app in a proxy, so its close() cannot be patched: follow its HTTP server instead.
  if (gateway) {
    app.getHttpServer().once('close', () => {
      gateway.server.closeAllConnections();
      gateway.server.close();
    });
  }
  return { app, worker: app.get(SyncWorkerService), identity, databaseUrl, agentPort: gateway?.port, agentCa: gateway?.ca };
}

/** Logs in on a node (against its replicated users) and returns an access token. */
export async function nodeLogin(node: NodeHandle, slug: string, username = 'owner', password = PASSWORD): Promise<string> {
  const res = await api(node.app).post('/api/v1/auth/login').send({ tenant: slug, username, password }).expect(200);
  return res.body.access_token;
}

/** Network that is down: every request fails before reaching the cloud. */
export const offline: typeof fetch = async () => {
  throw new TypeError('fetch failed: network is down');
};

/**
 * Flaky network for OFF-008: requests fail before arriving, or arrive and are
 * processed but the response is lost. Deterministic for a given seed.
 */
export function flakyNetwork(seed: number, dropBefore = 0.3, dropAfter = 0.3): typeof fetch {
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  return async (input, init) => {
    if (rand() < dropBefore) throw new TypeError('fetch failed: connection reset');
    const res = await fetch(input, init);
    if (rand() < dropAfter) {
      await res.arrayBuffer().catch(() => undefined);
      throw new TypeError('fetch failed: response lost');
    }
    return res;
  };
}

/** Runs a `select … as n` as the database owner, bypassing RLS, to check totals. */
export async function scalar(ownerUrl: string, sql: string, params: unknown[] = []): Promise<number> {
  const c = new Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    return Number((await c.query(sql, params)).rows[0].n);
  } finally {
    await c.end();
  }
}
