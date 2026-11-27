import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';
import { createApp } from '../src/bootstrap';
import { AppConfig } from '../src/config/config';
import { STATE_FILE } from './global-setup';

export const db = () => JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { ownerUrl: string; appUrl: string };

export const testConfig = (): AppConfig => ({
  databaseUrl: db().appUrl,
  deploymentMode: 'cloud',
  nodeId: '00000000-0000-7000-8000-0000000000aa',
  port: 0,
  jwtAccessSecret: 'test-secret-test-secret-test-secret-1234',
  accessTokenTtlSeconds: 900,
  refreshTokenTtlDays: 30,
  syncIntervalMs: 0,
  offlineCredentialHours: 72,
});

export async function startApp(): Promise<INestApplication> {
  const app = await createApp(testConfig(), { quiet: true });
  // Listen once so supertest reuses this server instead of opening one per request.
  await app.listen(0, '127.0.0.1');
  return app;
}

/** Connects as the database owner, for checks that must bypass the API (tampering, raw RLS). */
export async function ownerClient() {
  const c = new Client({ connectionString: db().ownerUrl });
  await c.connect();
  return c;
}

export async function appRoleClient() {
  const c = new Client({ connectionString: db().appUrl });
  await c.connect();
  return c;
}

let counter = 0;
export const PASSWORD = 'correct-horse-battery';

export interface Lab {
  slug: string;
  tenantId: string;
  branchId: string;
  ownerId: string;
  token: string;
  refresh: string;
}

/** Signs up a fresh lab and returns its ids and the owner's tokens. */
export async function signupLab(app: INestApplication, prefix = 'lab'): Promise<Lab> {
  const slug = `${prefix}-${process.pid}-${++counter}-${Date.now() % 100000}`;
  const res = await request(app.getHttpServer())
    .post('/api/v1/tenants/signup')
    .send({
      name: `Lab ${slug}`,
      slug,
      country: 'PK',
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      branch: { code: 'KHI', name: 'Karachi Main' },
      admin: { username: 'owner', display_name: 'Lab Owner', email: `owner@${slug}.test`, password: PASSWORD },
    })
    .expect(201);
  return {
    slug,
    tenantId: res.body.tenant.id,
    branchId: res.body.branch.id,
    ownerId: res.body.user.id,
    token: res.body.access_token,
    refresh: res.body.refresh_token,
  };
}

export const api = (app: INestApplication) => request(app.getHttpServer());
export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
