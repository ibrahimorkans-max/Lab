// Creates a demo lab for local development against a running cloud API:
// signup, one user per role, offline sign-off enabled, and a registered branch
// server whose identity is written to .data/node-identity.json.
//
//   node scripts/dev-seed.mjs [cloudUrl]
//
// Demo passwords are for local development only.
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CLOUD = process.argv[2] ?? 'http://localhost:3000';
const SLUG = 'demo';
const OWNER_PASSWORD = 'demo-owner-pass';
const STAFF_PASSWORD = 'demo-staff-pass';

async function call(method, path, body, token) {
  const res = await fetch(`${CLOUD}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = res.status === 204 ? null : await res.json();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const signup = await call('POST', '/api/v1/tenants/signup', {
  name: 'Demo Diagnostics', slug: SLUG, country: 'PK', currency: 'PKR', timezone: 'Asia/Karachi',
  branch: { code: 'KHI', name: 'Karachi Main' },
  admin: { username: 'owner', display_name: 'Demo Owner', email: 'owner@demo.test', password: OWNER_PASSWORD },
});
const token = signup.access_token;
const branchId = signup.branch.id;
await call('POST', '/api/v1/auth/reauth', { password: OWNER_PASSWORD }, token);
await call('PATCH', '/api/v1/tenant/settings', { offline_authorization: true }, token);

const roles = (await call('GET', '/api/v1/roles', null, token)).items;
const role = (name) => roles.find((r) => r.name === name).id;
const staff = [
  ['reception', 'Rabia Reception', 'Receptionist'],
  ['phleb', 'Farhan Phlebotomist', 'Phlebotomist'],
  ['tech', 'Tariq Technician', 'Laboratory Technician'],
  ['tech2', 'Hina Technician', 'Laboratory Technician'],
  ['path', 'Dr. Sara Pathologist', 'Pathologist', 'MBBS, FCPS (Chemical Pathology)'],
  ['cashier', 'Kamran Cashier', 'Cashier / Accountant'],
  ['stores', 'Sadia Stores', 'Inventory Manager'],
];
for (const [username, display_name, roleName, qualification] of staff) {
  await call('POST', '/api/v1/users', { username, display_name, qualification, password: STAFF_PASSWORD, roles: [{ role_id: role(roleName), branch_ids: [branchId] }] }, token);
}

// M5: a few stock items; reagents are used up when their tests are resulted.
for (const item of [
  { code: 'GLU-R', name: 'Glucose reagent', kind: 'reagent', unit: 'test', pack_size: 200, default_min: 100, default_reorder: 400, consumption: [{ test_code: 'GLUF', qty: 1 }] },
  { code: 'TSH-R', name: 'TSH reagent kit', kind: 'reagent', unit: 'test', pack_size: 100, default_min: 50, default_reorder: 200, consumption: [{ test_code: 'TSH', qty: 1 }] },
  { code: 'EDTA', name: 'EDTA tube (lavender)', kind: 'consumable', unit: 'pcs', pack_size: 100, default_min: 200, default_reorder: 500, consumption: [{ test_code: 'CBC', qty: 1 }, { test_code: 'HBA1C', qty: 1 }] },
  { code: 'SST', name: 'Serum tube (gold)', kind: 'consumable', unit: 'pcs', pack_size: 100, default_min: 200, default_reorder: 500 },
]) await call('POST', '/api/v1/inventory/items', item, token);

await call('POST', '/api/v1/auth/reauth', { password: OWNER_PASSWORD }, token);
const enrolled = await call('POST', '/api/v1/sync/nodes', { branch_id: branchId, name: 'Karachi branch server' }, token);
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const reg = await call('POST', '/sync/v1/register', {
  enrollment_token: enrolled.enrollment_token,
  public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  app_version: 'dev',
});
const file = resolve('.data/node-identity.json');
mkdirSync(resolve('.data'), { recursive: true });
writeFileSync(file, JSON.stringify({ ...reg, cloud_url: CLOUD, private_key_pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }, null, 2), { mode: 0o600 });

console.log(`Demo lab "${SLUG}" ready. Branch server identity: ${file}`);
console.log(`  owner / ${OWNER_PASSWORD}`);
for (const [u, , r] of staff) console.log(`  ${u.padEnd(9)} / ${STAFF_PASSWORD}  (${r})`);
