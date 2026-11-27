import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { api, bearer, db, Lab, PASSWORD, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, nodeLogin, NodeHandle, offline, scalar, startNode } from './sync-harness';

/**
 * M2 exit gate (spec section 17): AC-E2E-001 up to report printing, run on a
 * Branch Node with the internet down, then synchronized to the cloud.
 */
describe('Clinical workflow on a Branch Node', () => {
  let cloud: INestApplication;
  let lab: Lab;
  let node: NodeHandle;
  let nodeDb: { appUrl: string; ownerUrl: string };
  const tokens: Record<string, string> = {};
  const n = () => api(node.app);
  const as = (who: string) => bearer(tokens[who]);

  async function goOffline() {
    node.worker.useTransport(offline);
    await node.worker.runOnce();
    expect(node.worker.online).toBe(false);
  }
  async function goOnline() {
    node.worker.useTransport(fetch);
    const r = await node.worker.syncUntilIdle();
    expect(r.error).toBeUndefined();
    return r;
  }
  async function reauth(who: string, password = 'staff-password-1') {
    await n().post('/api/v1/auth/reauth').set(as(who)).send({ password }).expect(204);
  }

  beforeAll(async () => {
    cloud = await startApp();
    lab = await signupLab(cloud, 'clin');
    await api(cloud).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
    await api(cloud).patch('/api/v1/tenant/settings').set(bearer(lab.token)).send({ offline_authorization: true }).expect(200);

    const roles = (await api(cloud).get('/api/v1/roles').set(bearer(lab.token))).body.items as { id: string; name: string }[];
    const role = (name: string) => roles.find((r) => r.name === name)!.id;
    const staff: [string, string, string?][] = [
      ['recep', 'Receptionist'], ['phleb', 'Phlebotomist'], ['tech', 'Laboratory Technician'], ['tech2', 'Laboratory Technician'],
      ['path', 'Pathologist', 'MBBS, FCPS (Chemical Pathology)'],
    ];
    for (const [username, roleName, qualification] of staff) {
      await api(cloud).post('/api/v1/users').set(bearer(lab.token))
        .send({ username, display_name: `Dr ${username}`, qualification, password: 'staff-password-1', roles: [{ role_id: role(roleName), branch_ids: [lab.branchId] }] })
        .expect(201);
    }

    nodeDb = await createDatabase('clinnode');
    node = await startNode(await enrollNode(cloud, lab), nodeDb.appUrl);
    await goOnline();
    for (const [username] of staff) tokens[username] = await nodeLogin(node, lab.slug, username, 'staff-password-1');
  }, 90_000);

  afterAll(async () => {
    await node?.app.close();
    await cloud?.close();
  });

  describe('AC-E2E-001: a patient served end to end while the internet is down', () => {
    let patientId: string;
    let order: { id: string; order_no: string; items: { id: string; test_code: string }[]; specimens: { id: string; accession_no: string; container: string }[] };
    let reportVersion: { id: string; n: number; status: string; pdf_sha256: string };

    beforeAll(goOffline);

    it('registers the patient offline', async () => {
      const res = await n().post('/api/v1/patients').set(as('recep'))
        .send({ given_name: 'Ayesha', family_name: 'Khan', sex: 'F', birth_date: '1990-05-14', phone: '03001234567',
          identifiers: [{ type: 'CNIC', value: '42101-1234567-8' }], consents: [{ type: 'testing', text_version: 'v1', granted: true }] })
        .expect(201);
      patientId = res.body.id;
      expect(res.body.mrn).toMatch(/^KHI-\d{6}$/);
    });

    it('warns about a likely duplicate before registering the same person again', async () => {
      const res = await n().post('/api/v1/patients').set(as('recep'))
        .send({ given_name: 'Aysha', family_name: 'Khan', sex: 'F', birth_date: '1990-05-14', phone: '03001234567' })
        .expect(409);
      expect(res.body.code).toBe('possible_duplicate');
      expect(res.body.candidates[0].id).toBe(patientId);
    });

    it('orders CBC and Lipid Profile: two specimens with unique accession numbers', async () => {
      const res = await n().post('/api/v1/orders').set(as('recep'))
        .send({ patient_id: patientId, items: ['CBC', 'LIPID'], priority: 'routine', referring_doctor: 'Dr. Saleem', clinical: { fasting_hours: 10 } })
        .expect(201);
      order = res.body;
      expect(order.order_no).toMatch(/^KHI-\d{4}-\d{6}$/);
      expect(order.specimens).toHaveLength(2);
      expect(new Set(order.specimens.map((s) => s.accession_no)).size).toBe(2);
      expect(res.body.total_minor).toBe(80000 + 150000);
      expect(res.body.items.map((i: { status: string }) => i.status)).toEqual(['registered', 'registered']);
    });

    it('collects both specimens by barcode scan, refusing a mismatched scan', async () => {
      const [a, b] = order.specimens;
      const wrong = await n().post(`/api/v1/specimens/${a.id}/collect`).set(as('phleb')).send({ accession: b.accession_no }).expect(409);
      expect(wrong.body.code).toBe('barcode_mismatch');
      for (const s of order.specimens) await n().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
    });

    it('receives the specimens in the lab, which puts the tests on the worklist', async () => {
      for (const s of order.specimens) {
        const res = await n().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
        expect(res.body.status).toBe('received');
      }
      const wl = await n().get('/api/v1/worklist').set(as('tech')).expect(200);
      expect(wl.body.items.filter((i: { order_id: string }) => i.order_id === order.id)).toHaveLength(2);
    });

    it('enters results; flags and calculated values come from the catalog version of the order', async () => {
      const cbc = order.items.find((i) => i.test_code === 'CBC')!;
      const lipid = order.items.find((i) => i.test_code === 'LIPID')!;
      const r1 = await n().post(`/api/v1/order-items/${cbc.id}/results`).set(as('tech'))
        .send({ values: { HGB: 11.4, RBC: 4.3, HCT: 38.0, WBC: 7.2, PLT: 250 } }).expect(200);
      const by = Object.fromEntries(r1.body.results.map((r: { parameter_code: string }) => [r.parameter_code, r]));
      expect(by.HGB).toMatchObject({ value_numeric: 11.4, flag: 'L', status: 'entered' });
      expect(by.MCV).toMatchObject({ value_numeric: 88.4, flag: 'N' });
      expect(by.MCHC.value_numeric).toBe(30.0);

      const r2 = await n().post(`/api/v1/order-items/${lipid.id}/results`).set(as('tech'))
        .send({ values: { CHOL: 210, TG: 150, HDL: 55 } }).expect(200);
      expect(r2.body.results.find((r: { parameter_code: string }) => r.parameter_code === 'LDL')).toMatchObject({ value_numeric: 125, flag: 'H' });
    });

    it('blocks impossible values', async () => {
      const cbc = order.items.find((i) => i.test_code === 'CBC')!;
      const res = await n().post(`/api/v1/order-items/${cbc.id}/results`).set(as('tech')).send({ values: { HGB: 45 } }).expect(400);
      expect(res.body.code).toBe('invalid_value');
    });

    it('requires a second person to verify (RES-007)', async () => {
      const cbc = order.items.find((i) => i.test_code === 'CBC')!;
      const res = await n().post(`/api/v1/order-items/${cbc.id}/verify`).set(as('tech')).expect(409);
      expect(res.body.code).toBe('same_person');
      for (const i of order.items) {
        const v = await n().post(`/api/v1/order-items/${i.id}/verify`).set(as('tech2')).expect(200);
        expect(v.body.results.every((r: { status: string }) => r.status === 'verified')).toBe(true);
      }
    });

    it('a report before authorization is refused: nothing unauthorized is ever printed', async () => {
      const res = await n().post(`/api/v1/orders/${order.id}/report`).set(as('path')).send({}).expect(409);
      expect(res.body.code).toBe('nothing_to_report');
    });

    it('the pathologist authorizes offline with a fresh password and an electronic signature', async () => {
      const ids = order.items.map((i) => i.id);
      const denied = await n().post('/api/v1/results/authorize').set(as('path')).send({ order_item_ids: ids }).expect(403);
      expect(denied.body.code).toBe('reauth_required');
      await reauth('path');
      const res = await n().post('/api/v1/results/authorize').set(as('path')).send({ order_item_ids: ids }).expect(200);
      const signed = res.body.flatMap((x: { results: { status: string; signature: Record<string, unknown> }[] }) => x.results);
      expect(signed.every((r: { status: string }) => r.status === 'authorized')).toBe(true);
      expect(signed[0].signature).toMatchObject({ name: 'Dr path', qualification: 'MBBS, FCPS (Chemical Pathology)', offline: true });
      expect(signed[0].signature.sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it('an authorized result is locked against ordinary edits (RES-008)', async () => {
      const cbc = order.items.find((i) => i.test_code === 'CBC')!;
      const res = await n().post(`/api/v1/order-items/${cbc.id}/results`).set(as('tech')).send({ values: { HGB: 12.0 } }).expect(409);
      expect(res.body.code).toBe('result_locked');
    });

    it('issues and prints a final report with a stored PDF', async () => {
      const res = await n().post(`/api/v1/orders/${order.id}/report`).set(as('path')).send({}).expect(201);
      reportVersion = res.body;
      expect(reportVersion).toMatchObject({ n: 1, status: 'final', created: true, issued_offline: true });
      const pdf = await n().get(`/api/v1/reports/versions/${reportVersion.id}/pdf`).set(as('recep')).buffer(true).parse(binary).expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
      expect(sha256(pdf.body)).toBe(reportVersion.pdf_sha256);

      // Issuing again with nothing changed is a reprint of the same stored version (RPT-004).
      const again = await n().post(`/api/v1/orders/${order.id}/report`).set(as('path')).send({}).expect(201);
      expect(again.body).toMatchObject({ id: reportVersion.id, created: false });
    });

    it('after reconnecting, the cloud holds exactly what was done offline, once', async () => {
      await goOnline();
      const owner = db().ownerUrl;
      expect(await scalar(owner, 'select count(*) as n from patient where id = $1', [patientId])).toBe(1);
      expect(await scalar(owner, 'select count(*) as n from lab_order where id = $1', [order.id])).toBe(1);
      expect(await scalar(owner, 'select count(*) as n from specimen where order_id = $1', [order.id])).toBe(2);
      const resultCount = `select count(*) as n from result where order_id = $1 and status = 'authorized'`;
      expect(await scalar(owner, resultCount, [order.id])).toBe(await scalar(nodeDb.ownerUrl, resultCount, [order.id]));
      expect(await scalar(owner, 'select count(*) as n from result_version v join result r on r.id = v.result_id where r.order_id = $1', [order.id]))
        .toBe(await scalar(nodeDb.ownerUrl, 'select count(*) as n from result_version v join result r on r.id = v.result_id where r.order_id = $1', [order.id]));
      expect(await scalar(owner, 'select count(*) as n from report_version where id = $1', [reportVersion.id])).toBe(1);
      expect(await scalar(owner, `select count(*) as n from change_event where sync_status = 'conflict' and tenant_id = $1`, [lab.tenantId])).toBe(0);
    });

    it('the owner reads the same report in the cloud; the PDF bytes are identical', async () => {
      const o = await api(cloud).get(`/api/v1/orders/${order.id}`).set(bearer(lab.token)).expect(200);
      expect(o.body.items.every((i: { status: string }) => i.status === 'reported')).toBe(true);
      const pdf = await api(cloud).get(`/api/v1/reports/versions/${reportVersion.id}/pdf`).set(bearer(lab.token)).buffer(true).parse(binary).expect(200);
      expect(sha256(pdf.body)).toBe(reportVersion.pdf_sha256);
    });

    it('another lab cannot see it, and the public check shows no patient data', async () => {
      const other = await signupLab(cloud, 'clin-other');
      await api(cloud).get(`/api/v1/orders/${order.id}`).set(bearer(other.token)).expect(404);
      await api(cloud).get(`/api/v1/reports/versions/${reportVersion.id}/pdf`).set(bearer(other.token)).expect(404);

      const contentSha = await scalarText(db().ownerUrl, 'select content_sha256 as n from report_version where id = $1', [reportVersion.id]);
      const check = await api(cloud).get(`/api/v1/reports/verify/${reportVersion.id}?h=${contentSha.slice(0, 16)}`).expect(200);
      expect(check.body).toMatchObject({ valid: true, status: 'final', superseded: false });
      expect(JSON.stringify(check.body)).not.toMatch(/Ayesha|Khan|KHI-/);
      const forged = await api(cloud).get(`/api/v1/reports/verify/${reportVersion.id}?h=0000000000000000`).expect(200);
      expect(forged.body.valid).toBe(false);
    });

    it('an amendment needs a reason and re-authorization, and produces a corrected report', async () => {
      const lipid = order.items.find((i) => i.test_code === 'LIPID')!;
      await reauth('path');
      const amended = await n().post(`/api/v1/order-items/${lipid.id}/amend`).set(as('path'))
        .send({ values: { HDL: 45 }, reason: 'Transcription error: analyzer printout shows 45' }).expect(200);
      const hdl = amended.body.results.find((r: { parameter_code: string }) => r.parameter_code === 'HDL');
      expect(hdl).toMatchObject({ value_numeric: 45, status: 'verified', amended: true });

      const early = await n().post(`/api/v1/orders/${order.id}/report`).set(as('path')).send({}).expect(409);
      expect(early.body.code).toBe('awaiting_reauthorization');

      await n().post('/api/v1/results/authorize').set(as('path')).send({ order_item_ids: [lipid.id] }).expect(200);
      const v2 = await n().post(`/api/v1/orders/${order.id}/report`).set(as('path')).send({}).expect(201);
      expect(v2.body).toMatchObject({ n: 2, status: 'corrected', change_note: 'Amended results: HDL cholesterol, LDL cholesterol (Friedewald)' });

      // Version 1 stays available exactly as issued; the public check now reports it as superseded.
      const v1 = await n().get(`/api/v1/reports/versions/${reportVersion.id}/pdf`).set(as('recep')).buffer(true).parse(binary).expect(200);
      expect(sha256(v1.body)).toBe(reportVersion.pdf_sha256);
      await goOnline();
      const check = await api(cloud).get(`/api/v1/reports/verify/${reportVersion.id}`).expect(200);
      expect(check.body.superseded).toBe(true);

      const history = await n().get(`/api/v1/results/${hdl.id}/history`).set(as('tech')).expect(200);
      expect(history.body.items.map((v: { action: string }) => v.action)).toEqual(['enter', 'verify', 'authorize', 'amend', 'authorize']);
    });
  });

  describe('safety rules', () => {
    async function readyOrder(tests: string[], values: Record<string, Record<string, number | string>>, patient = { given_name: 'Bilal', family_name: `Ahmed ${Date.now()}`, sex: 'M', birth_date: '1975-01-01' }) {
      const p = await n().post('/api/v1/patients').set(as('recep')).send({ ...patient, confirm_not_duplicate: true }).expect(201);
      const o = (await n().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.body.id, items: tests, priority: 'stat' }).expect(201)).body;
      for (const s of o.specimens) {
        await n().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
        await n().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
      }
      const out = [];
      for (const i of o.items) out.push((await n().post(`/api/v1/order-items/${i.id}/results`).set(as('tech')).send({ values: values[i.test_code] }).expect(200)).body);
      return { order: o, entries: out };
    }

    it('a critical value opens a call-back case that records who was told', async () => {
      const { entries } = await readyOrder(['ELEC'], { ELEC: { NA: 140, K: 6.8, CL: 101 } });
      expect(entries[0].critical_result_ids).toHaveLength(1);
      const open = await n().get('/api/v1/criticals').set(as('tech')).expect(200);
      const c = open.body.items.find((x: { id: string }) => x.id === entries[0].critical_result_ids[0]);
      expect(c).toMatchObject({ flag: 'HH', value: '6.8 mmol/L', parameter_name: 'Potassium' });
      const ack = await n().post(`/api/v1/criticals/${c.id}/acknowledge`).set(as('tech')).send({ notified_person: 'Dr. Rana, ER', read_back: true }).expect(200);
      expect(ack.body).toMatchObject({ status: 'acknowledged', notified_person: 'Dr. Rana, ER', read_back: true });
    });

    it('technical-release tests are released by verification alone (AUT-005)', async () => {
      const { order } = await readyOrder(['GLUF'], { GLUF: { GLU: 92 } });
      const v = await n().post(`/api/v1/order-items/${order.items[0].id}/verify`).set(as('tech2')).expect(200);
      expect(v.body.results[0]).toMatchObject({ status: 'authorized', flag: 'N' });
      expect(v.body.results[0].signature.name).toBe('Dr tech2');
    });

    it('a rejected specimen can be recollected under a new barcode', async () => {
      const p = await n().post('/api/v1/patients').set(as('recep')).send({ given_name: 'Sana', sex: 'F', birth_date: '2001-02-03', confirm_not_duplicate: true }).expect(201);
      const o = (await n().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.body.id, items: ['CBC'], priority: 'routine' }).expect(201)).body;
      const s = o.specimens[0];
      await n().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
      const r = await n().post(`/api/v1/specimens/${s.id}/reject`).set(as('tech')).send({ reason: 'clotted', recollect: true }).expect(200);
      expect(r.body.status).toBe('rejected');
      expect(r.body.replacement).toMatchObject({ status: 'to_collect', parent_specimen_id: s.id });
      expect(r.body.replacement.accession_no).not.toBe(s.accession_no);
    });

    it('offline authorization is refused when the lab policy disallows it (AUT-006)', async () => {
      await api(cloud).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
      await api(cloud).patch('/api/v1/tenant/settings').set(bearer(lab.token)).send({ offline_authorization: false }).expect(200);
      await goOnline();
      const { order } = await readyOrder(['TSH'], { TSH: { TSHV: 2.1 } });
      await n().post(`/api/v1/order-items/${order.items[0].id}/verify`).set(as('tech2')).expect(200);
      await goOffline();
      await reauth('path');
      const res = await n().post('/api/v1/results/authorize').set(as('path')).send({ order_item_ids: [order.items[0].id] }).expect(409);
      expect(res.body.code).toBe('offline_authorization_disabled');
      await goOnline();
      await reauth('path');
      await n().post('/api/v1/results/authorize').set(as('path')).send({ order_item_ids: [order.items[0].id] }).expect(200);
    });

    it('an authorization by someone whose rights were removed is accepted but opens a review case (AUT-007)', async () => {
      const { order } = await readyOrder(['HBA1C'], { HBA1C: { A1C: 6.1 } });
      // HbA1c is technical-release: the verifier signs. Remove tech2's role in the cloud before the node syncs.
      const user = (await api(cloud).get('/api/v1/users').set(bearer(lab.token))).body.items.find((u: { username: string }) => u.username === 'tech2');
      const detail = (await api(cloud).get(`/api/v1/users/${user.id}`).set(bearer(lab.token))).body;
      await goOffline();
      await n().post(`/api/v1/order-items/${order.items[0].id}/verify`).set(as('tech2')).expect(200);
      await api(cloud).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
      await api(cloud).delete(`/api/v1/users/${user.id}/roles/${detail.roles[0].role_id}`).set(bearer(lab.token)).expect(204);
      await goOnline();
      const conflicts = (await api(cloud).get('/api/v1/sync/conflicts?status=open').set(bearer(lab.token))).body.items;
      const review = conflicts.find((c: { kind: string; aggregate: string }) => c.kind === 'authorization_review' && c.aggregate === 'result');
      expect(review.detail.reason).toBe('user does not hold result:authorize for this branch');
      expect(await scalar(db().ownerUrl, `select count(*) as n from result where order_id = $1 and status = 'authorized'`, [order.id])).toBe(1);
    });

    it('a patient registered again after the warning is flagged for review in the cloud (PAT-005)', async () => {
      await n().post('/api/v1/patients').set(as('recep'))
        .send({ given_name: 'Ayesha', family_name: 'Khan', sex: 'F', birth_date: '1990-05-14', identifiers: [{ type: 'CNIC', value: '42101-1234567-8' }], confirm_not_duplicate: true })
        .expect(201);
      await goOnline();
      const conflicts = (await api(cloud).get('/api/v1/sync/conflicts?status=open').set(bearer(lab.token))).body.items;
      expect(conflicts.some((c: { kind: string }) => c.kind === 'possible_duplicate')).toBe(true);
    });

    it('after 72 hours without reaching the cloud, the node stops accepting logins (SYN-030/031)', async () => {
      await goOffline();
      (node.worker as unknown as { lastSuccessAt: Date | null }).lastSuccessAt = new Date(Date.now() - 73 * 3600_000);
      const res = await n().post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'recep', password: 'staff-password-1' }).expect(401);
      expect(res.body.code).toBe('offline_credentials_expired');
      await n().get('/api/v1/auth/me').set(as('recep')).expect(401);
      await goOnline();
      await n().get('/api/v1/auth/me').set(as('recep')).expect(200);
    });

    it('clinical writes are refused in the cloud: records belong to the branch node', async () => {
      const res = await api(cloud).post('/api/v1/patients').set(bearer(lab.token)).send({ given_name: 'X', sex: 'M' }).expect(409);
      expect(res.body.code).toBe('node_only');
    });
  });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function binary(res: any, cb: (err: Error | null, body: any) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

function sha256(b: Buffer): string {
  return require('node:crypto').createHash('sha256').update(b).digest('hex');
}

async function scalarText(url: string, sql: string, params: unknown[]): Promise<string> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return String((await c.query(sql, params)).rows[0].n);
  } finally {
    await c.end();
  }
}
