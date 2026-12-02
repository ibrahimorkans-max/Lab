import { mkdtempSync, writeFileSync } from 'node:fs';
import { AddressInfo, createConnection, createServer, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { enrollAgent, RunningAgent, startAgent } from './go-agent';
import { AstmReceiver, AstmSender } from './sim/astm';
import { MllpReceiver, wrap } from './sim/mllp';
import { api, bearer, db, Lab, PASSWORD, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, nodeLogin, NodeHandle, scalar, startNode } from './sync-harness';

/**
 * M4 exit gate (spec section 17): OFF-014, and a simulator conformance run for each
 * of the five analyzer profiles, through the real Device Agent and Branch Node.
 * The simulators speak the wire protocols; vendor-specific details still need the
 * on-site test the gate also requires.
 */
describe('Instrument integration through the Device Agent', () => {
  let cloud: INestApplication;
  let lab: Lab;
  let node: NodeHandle;
  let nodeDb: { appUrl: string; ownerUrl: string };
  let nodeUrl: string;
  let agent: RunningAgent;
  let agentUrl: string;
  let auServer: Server;
  let auSocket: Socket | null = null;
  let printerServer: Server;
  const printed: string[] = [];
  const ports: Record<string, number> = {};
  const folder = mkdtempSync(join(tmpdir(), 'maglumi-'));
  const t: Record<string, string> = {};
  const n = () => api(node.app);
  const as = (u: string) => bearer(t[u]);

  /** A new agent on the Instruments screen, enrolled into a fresh data folder. */
  async function enrolledAgent(name: string): Promise<{ id: string; dir: string }> {
    await n().post('/api/v1/auth/reauth').set(as('owner')).send({ password: PASSWORD }).expect(204);
    const a = (await n().post('/api/v1/instruments/agents').set(as('owner')).send({ name }).expect(201)).body;
    expect(a.enrollment_code).toMatch(/^[A-Za-z0-9_-]{32}\.[0-9a-f]{64}$/);
    const dir = mkdtempSync(join(tmpdir(), 'agent-data-'));
    await enrollAgent(agentUrl, a.enrollment_code, dir);
    return { id: a.id, dir };
  }

  const freePort = () => new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

  async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 10_000): Promise<T> {
    const until = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** A received specimen for the given tests, ready for analyzer results. */
  async function specimenFor(tests: string[], patient = { given_name: 'Analyzer', sex: 'M', birth_date: '1980-02-02' }) {
    const p = (await n().post('/api/v1/patients').set(as('recep')).send({ ...patient, family_name: `P${Date.now() % 100000}`, confirm_not_duplicate: true }).expect(201)).body;
    const o = (await n().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.id, items: tests, priority: 'routine' }).expect(201)).body;
    for (const s of o.specimens) {
      await n().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
      await n().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
    }
    return { order: o, accession: (code: string) => o.specimens.find((s: { item_ids: string[] }) => s.item_ids.includes(o.items.find((i: { test_code: string }) => i.test_code === code).id)).accession_no as string };
  }

  const resultsOf = async (orderId: string, test: string) => {
    const o = (await n().get(`/api/v1/orders/${orderId}`).set(as('tech')).expect(200)).body;
    const item = o.items.find((i: { test_code: string }) => i.test_code === test);
    return Object.fromEntries(item.results.map((r: { parameter_code: string }) => [r.parameter_code, r])) as Record<string, { value_numeric: number; value_text: string; status: string; flag: string; id: string }>;
  };

  /** An analyzer that dials the agent's TCP port and sends one ASTM session. */
  async function astmSend(port: number, records: string[]) {
    const s = createConnection({ host: '127.0.0.1', port });
    await new Promise((r) => s.once('connect', r));
    const sender = new AstmSender({ write: (d: Buffer) => s.write(d) }, 5000);
    s.on('data', (d) => sender.feed(d));
    await sender.send(records);
    s.end();
  }

  const msgs = async (status?: string) => (await n().get(`/api/v1/instruments/messages${status ? `?status=${status}` : ''}`).set(as('owner')).expect(200)).body.items as { id: string; status: string; detail: string; analyzer_code: string; accessions: string[] }[];

  beforeAll(async () => {
    cloud = await startApp();
    lab = await signupLab(cloud, 'inst');
    const roles = (await api(cloud).get('/api/v1/roles').set(bearer(lab.token))).body.items as { id: string; name: string }[];
    const role = (name: string) => roles.find((r) => r.name === name)!.id;
    for (const [u, r] of [['recep', 'Receptionist'], ['phleb', 'Phlebotomist'], ['tech', 'Laboratory Technician'], ['tech2', 'Laboratory Technician']]) {
      await api(cloud).post('/api/v1/users').set(bearer(lab.token)).send({ username: u, display_name: u, password: 'staff-password-1', roles: [{ role_id: role(r), branch_ids: [lab.branchId] }] }).expect(201);
    }
    nodeDb = await createDatabase('instnode');
    node = await startNode(await enrollNode(cloud, lab), nodeDb.appUrl, { agentGateway: true });
    agentUrl = `https://127.0.0.1:${node.agentPort}`;
    node.worker.useTransport(fetch);
    await node.worker.syncUntilIdle();
    nodeUrl = `http://127.0.0.1:${(node.app.getHttpServer().address() as AddressInfo).port}`;
    for (const u of ['recep', 'phleb', 'tech', 'tech2']) t[u] = await nodeLogin(node, lab.slug, u, 'staff-password-1');
    t.owner = await nodeLogin(node, lab.slug);


    const cbc = ['WBC', 'RBC', 'HGB', 'HCT', 'PLT'].map((c) => ({ instrument_code: c, test_code: 'CBC', parameter_code: c }));
    const analyzers = [
      { code: 'XN1', name: 'Sysmex XN-1000', model: 'sysmex-xn', mappings: cbc },
      { code: 'BC5000', name: 'Mindray BC-5000', model: 'mindray-bc5000', mappings: cbc },
      { code: 'C111', name: 'cobas c 111', model: 'roche-cobas-c111', mappings: [{ instrument_code: '401', test_code: 'GLUF', parameter_code: 'GLU' }] },
      { code: 'AU480', name: 'AU480', model: 'beckman-au480', mappings: [['NA', 'NA'], ['K', 'K'], ['CL', 'CL']].map(([i, p]) => ({ instrument_code: `E${i}`, test_code: 'ELEC', parameter_code: p })) },
      // MAGLUMI reports TSH in mIU/L, numerically the same as µIU/mL: factor 1 kept explicit.
      { code: 'MAGLUMI', name: 'MAGLUMI 800', model: 'snibe-maglumi', mappings: [{ instrument_code: 'TSH', test_code: 'TSH', parameter_code: 'TSHV', factor: 1 }] },
    ];
    for (const a of analyzers) await n().post('/api/v1/instruments/analyzers').set(as('owner')).send(a).expect(201);

    // The AU480 is a TCP server the agent dials; the label printer is a raw TCP 9100 printer.
    auServer = createServer((s) => {
      s.on("error", () => undefined); // the agent process may be stopped abruptly
      auSocket = s;
    });
    await new Promise<void>((r) => auServer.listen(0, '127.0.0.1', () => r()));
    printerServer = createServer((s) => {
      s.on("error", () => undefined);
      const chunks: Buffer[] = [];
      s.on('data', (c) => chunks.push(c));
      s.on('end', () => printed.push(Buffer.concat(chunks).toString('utf8')));
    });
    await new Promise<void>((r) => printerServer.listen(0, '127.0.0.1', () => r()));

    for (const k of ['XN1', 'BC5000', 'C111']) ports[k] = await freePort();
    const bench = await enrolledAgent('Lab bench agent');
    agent = await startAgent({
      node: { url: agentUrl },
      data_dir: bench.dir,
      forward_interval_ms: 200,
      print_interval_ms: 300,
      analyzers: [
        { code: 'XN1', protocol: 'astm', transport: { type: 'tcp-server', port: ports.XN1, host: '127.0.0.1' } },
        { code: 'BC5000', protocol: 'hl7', transport: { type: 'tcp-server', port: ports.BC5000, host: '127.0.0.1' } },
        { code: 'C111', protocol: 'astm', transport: { type: 'tcp-server', port: ports.C111, host: '127.0.0.1' } },
        { code: 'AU480', protocol: 'astm', transport: { type: 'tcp-client', host: '127.0.0.1', port: (auServer.address() as AddressInfo).port } },
        { code: 'MAGLUMI', protocol: 'astm', transport: { type: 'folder', path: folder } },
      ],
      printers: [{ id: 'lbl-1', name: 'Reception labels', kind: 'label', type: 'tcp', host: '127.0.0.1', port: (printerServer.address() as AddressInfo).port }],
    });
  }, 120_000);

  afterAll(async () => {
    await agent?.stop();
    auSocket?.destroy();
    await new Promise((r) => auServer?.close(r));
    await new Promise((r) => printerServer?.close(r));
    await node?.app.close();
    await cloud?.close();
  });

  describe('driver conformance (simulators)', () => {
    it('Sysmex XN (ASTM, barcode in O-3 component 3): CBC results import as entered, by the analyzer', async () => {
      const { order, accession } = await specimenFor(['CBC']);
      const acc = accession('CBC');
      await astmSend(ports.XN1, [
        'H|\\^&|||XN-1000^00-24^12345^^^^BV123456||||||||E1394-97',
        'P|1',
        `O|1|^^${acc}^B|^1^1|^^^^WBC\\^^^^RBC|||||||N||||||||||||||F`,
        'R|1|^^^^WBC^1|7.2|10*3/uL||N||F||||20261127101500',
        'R|2|^^^^RBC^1|4.31|10*6/uL||N||F||||20261127101500',
        'R|3|^^^^HGB^1|13.9|g/dL||N||F||||20261127101500',
        'R|4|^^^^HCT^1|41.2|%||N||F||||20261127101500',
        'R|5|^^^^PLT^1|250|10*3/uL||N||F||||20261127101500',
        'L|1|N',
      ].map((r) => r.replace('^^^^WBC^1', '^^^WBC').replace('^^^^RBC^1', '^^^RBC').replace('^^^^HGB^1', '^^^HGB').replace('^^^^HCT^1', '^^^HCT').replace('^^^^PLT^1', '^^^PLT')));
      const r = await waitFor(async () => {
        const x = await resultsOf(order.id, 'CBC');
        return x.PLT ? x : null;
      }, 'XN results');
      expect(r.HGB).toMatchObject({ value_numeric: 13.9, status: 'entered', flag: 'N' });
      expect(r.MCV.value_numeric).toBe(95.6); // calculated by the LIMS, not imported
      const v = await scalarText(nodeDb.ownerUrl, `select source || ':' || coalesce(user_id::text, 'none') as n from result_version where result_id = $1 order by n desc limit 1`, [r.HGB.id]);
      expect(v).toBe('analyzer:none');
    });

    it('Mindray BC-5000 (HL7 ORU^R01 over MLLP): acknowledged with AA and imported', async () => {
      const { order, accession } = await specimenFor(['CBC']);
      const acc = accession('CBC');
      const s = createConnection({ host: '127.0.0.1', port: ports.BC5000 });
      await new Promise((r) => s.once('connect', r));
      const acks: string[] = [];
      const rx = new MllpReceiver();
      rx.on('message', (m: string) => acks.push(m));
      s.on('data', (d) => rx.feed(d));
      const obx = (i: number, code: string, v: string, u: string) => `OBX|${i}|NM|${code}^${code}^LN||${v}|${u}|||||F|||20261127102000`;
      s.write(wrap([
        'MSH|^~\\&|BC-5000|Mindray|LIS|LAB|20261127102000||ORU^R01|MSG-7781|P|2.3.1',
        'PID|1||',
        `OBR|1||${acc}|00001^Automated Count^99MRC`,
        obx(1, 'WBC', '5.4', '10^9/L'), obx(2, 'RBC', '4.80', '10^12/L'), obx(3, 'HGB', '14.6', 'g/dL'), obx(4, 'HCT', '43.0', '%'), obx(5, 'PLT', '310', '10^9/L'),
      ].join('\r') + '\r'));
      await waitFor(async () => acks.length > 0, 'HL7 ACK');
      expect(acks[0]).toMatch(/MSA\|AA\|MSG-7781/);
      s.end();
      const r = await waitFor(async () => ((await resultsOf(order.id, 'CBC')).WBC ? resultsOf(order.id, 'CBC') : null), 'BC5000 results');
      expect(r.WBC).toMatchObject({ value_numeric: 5.4, status: 'entered' });
    });

    it('Roche cobas c 111 (ASTM host query, INS-008): the analyzer asks for its worklist and gets the ordered tests', async () => {
      const { order, accession } = await specimenFor(['GLUF']);
      const acc = accession('GLUF');
      // The analyzer sends a query and then listens for the host's answer.
      const s = createConnection({ host: '127.0.0.1', port: ports.C111 });
      await new Promise((r) => s.once('connect', r));
      const answers: string[] = [];
      const rx = new AstmReceiver({ write: (d: Buffer) => s.write(d) });
      rx.on('message', (m: string) => answers.push(m));
      const sender = new AstmSender({ write: (d: Buffer) => s.write(d) }, 5000);
      s.on('data', (d) => { sender.feed(d); rx.feed(d); });
      await sender.send(['H|\\^&|||c111', `Q|1|^${acc}||ALL||||||||O`, 'L|1|N']);
      const answer = await waitFor(async () => answers[0], 'query answer');
      expect(answer).toContain(`O|1|${acc}||^^^401|R`);

      // It runs the test and reports the result on the same link.
      await sender.send(['H|\\^&|||c111', 'P|1', `O|1|${acc}||^^^401`, 'R|1|^^^401|104|mg/dL||H||F', 'L|1|N']);
      s.end();
      const r = await waitFor(async () => ((await resultsOf(order.id, 'GLUF')).GLU ? resultsOf(order.id, 'GLUF') : null), 'c111 result');
      expect(r.GLU).toMatchObject({ value_numeric: 104, flag: 'H', status: 'entered' });
    });

    it('Beckman AU480 (ASTM, the agent dials the analyzer): electrolytes import', async () => {
      const { order, accession } = await specimenFor(['ELEC']);
      const acc = accession('ELEC');
      const sock = await waitFor(async () => auSocket, 'agent connection to AU480');
      const sender = new AstmSender({ write: (d: Buffer) => sock.write(d) }, 5000);
      sock.on('data', (d) => sender.feed(d));
      await sender.send(['H|\\^&|||AU480', 'P|1', `O|1|${acc}||^^^ENA\\^^^EK\\^^^ECL`, 'R|1|^^^ENA|141|mmol/L||N||F', 'R|2|^^^EK|4.3|mmol/L||N||F', 'R|3|^^^ECL|102|mmol/L||N||F', 'L|1|N']);
      const r = await waitFor(async () => ((await resultsOf(order.id, 'ELEC')).CL ? resultsOf(order.id, 'ELEC') : null), 'AU480 results');
      expect([r.NA.value_numeric, r.K.value_numeric, r.CL.value_numeric]).toEqual([141, 4.3, 102]);
    });

    it('Snibe MAGLUMI (ASTM file in a watched folder): TSH imports', async () => {
      const { order, accession } = await specimenFor(['TSH'], { given_name: 'Maglumi', sex: 'F', birth_date: '1985-06-06' });
      const acc = accession('TSH');
      writeFileSync(join(folder, `${acc}.astm`), ['H|\\^&|||Maglumi 800', 'P|1', `O|1|${acc}||^^^TSH`, 'R|1|^^^TSH|2.15|mIU/L||N||F', 'L|1|N'].join('\r\n'));
      const r = await waitFor(async () => ((await resultsOf(order.id, 'TSH')).TSHV ? resultsOf(order.id, 'TSH') : null), 'MAGLUMI result');
      expect(r.TSHV).toMatchObject({ value_numeric: 2.15, status: 'entered' });
    });
  });

  describe('safety', () => {
    it('OFF-014: the same message sent three times imports once and logs two duplicates', async () => {
      const { order, accession } = await specimenFor(['GLUF']);
      const records = ['H|\\^&|||c111', 'P|1', `O|1|${accession('GLUF')}||^^^401`, 'R|1|^^^401|88|mg/dL||N||F', 'L|1|N'];
      for (let i = 0; i < 3; i++) await astmSend(ports.C111, records);
      await waitFor(async () => (await msgs()).filter((m) => m.accessions?.includes(accession('GLUF'))).length === 3, 'three messages');
      const mine = (await msgs()).filter((m) => m.accessions?.includes(accession('GLUF')) || m.detail?.startsWith('Same content'));
      const forThis = mine.filter((m) => m.status === 'imported' && m.accessions.includes(accession('GLUF')));
      expect(forThis).toHaveLength(1);
      expect(mine.filter((m) => m.status === 'duplicate').length).toBeGreaterThanOrEqual(2);
      const r = await resultsOf(order.id, 'GLUF');
      expect(await scalar(nodeDb.ownerUrl, 'select count(*) as n from result_version where result_id = $1', [r.GLU.id])).toBe(1);
    });

    it('imported results are never authorized automatically, even for tests released by verification (INS-007)', async () => {
      const { order, accession } = await specimenFor(['GLUF']);
      await astmSend(ports.C111, ['H|\\^&|||c111', 'P|1', `O|1|${accession('GLUF')}||^^^401`, 'R|1|^^^401|91|mg/dL||N||F', 'L|1|N']);
      const r = await waitFor(async () => ((await resultsOf(order.id, 'GLUF')).GLU ? resultsOf(order.id, 'GLUF') : null), 'result');
      expect(r.GLU.status).toBe('entered');
      // A person can verify it straight away: there is no human "enterer" to exclude.
      const v = await n().post(`/api/v1/order-items/${order.items[0].id}/verify`).set(as('tech')).expect(200);
      expect(v.body.results[0].status).toBe('authorized');
    });

    it('quarantines what it cannot match, and imports it once a person fixes the mapping (INS-006)', async () => {
      await astmSend(ports.C111, ['H|\\^&|||c111', 'P|1', 'O|1|KHI269999999||^^^401', 'R|1|^^^401|90|mg/dL||N||F', 'L|1|N']);
      const unknown = await waitFor(async () => (await msgs('quarantined')).find((m) => m.detail === 'No specimen with barcode KHI269999999'), 'unknown barcode quarantine');
      expect(unknown).toBeTruthy();

      const { order, accession } = await specimenFor(['HBA1C']);
      await astmSend(ports.C111, ['H|\\^&|||c111', 'P|1', `O|1|${accession('HBA1C')}||^^^A1C-2`, 'R|1|^^^A1C-2|6.4|%||H||F', 'L|1|N']);
      const unmapped = await waitFor(async () => (await msgs('quarantined')).find((m) => m.detail === 'Instrument code A1C-2 is not mapped to a test'), 'unmapped quarantine');
      expect((await resultsOf(order.id, 'HBA1C')).A1C).toBeUndefined();

      const c111 = (await n().get('/api/v1/instruments/analyzers').set(as('owner')).expect(200)).body.items.find((a: { code: string }) => a.code === 'C111');
      await n().post('/api/v1/auth/reauth').set(as('owner')).send({ password: PASSWORD }).expect(204);
      await n().patch(`/api/v1/instruments/analyzers/${c111.id}`).set(as('owner')).set('If-Match', `"${c111.version}"`)
        .send({ mappings: [...c111.mappings, { instrument_code: 'A1C-2', test_code: 'HBA1C', parameter_code: 'A1C' }] }).expect(200);
      const out = await n().post(`/api/v1/instruments/messages/${unmapped.id}/reprocess`).set(as('tech')).expect(200);
      expect(out.body).toMatchObject({ status: 'imported', imported: 1 });
      expect((await resultsOf(order.id, 'HBA1C')).A1C).toMatchObject({ value_numeric: 6.4, flag: 'H' });

      await n().post(`/api/v1/instruments/messages/${unknown.id}/discard`).set(as('tech')).send({ reason: 'Test tube from another lab' }).expect(204);
      expect((await msgs('discarded')).some((m) => m.id === unknown.id)).toBe(true);
    });

    it('a rerun from the analyzer never overwrites a verified result; it waits in quarantine', async () => {
      const { order, accession } = await specimenFor(['ELEC']);
      const sock = auSocket!;
      const sender = new AstmSender({ write: (d: Buffer) => sock.write(d) }, 5000);
      const feed = (d: Buffer) => sender.feed(d);
      sock.on('data', feed);
      const send = (na: string) => sender.send(['H|\\^&|||AU480', 'P|1', `O|1|${accession('ELEC')}||^^^ENA`, `R|1|^^^ENA|${na}|mmol/L||N||F`, 'R|2|^^^EK|4.1|mmol/L||N||F', 'R|3|^^^ECL|100|mmol/L||N||F', 'L|1|N']);
      await send('139');
      await waitFor(async () => ((await resultsOf(order.id, 'ELEC')).NA ? true : null), 'first run');
      await n().post(`/api/v1/order-items/${order.items[0].id}/verify`).set(as('tech2')).expect(200);
      await send('150');
      await waitFor(async () => (await msgs('quarantined')).find((m) => m.accessions?.includes(accession('ELEC'))), 'locked quarantine');
      sock.off('data', feed);
      expect((await resultsOf(order.id, 'ELEC')).NA).toMatchObject({ value_numeric: 139, status: 'authorized' });
    });
  });

  describe('labels and the agent spool', () => {
    it('prints a ZPL label on the agent’s label printer (SPC-002/003)', async () => {
      const { order } = await specimenFor(['CBC']);
      const printers = await waitFor(async () => {
        const items = (await n().get('/api/v1/instruments/printers').set(as('recep')).expect(200)).body.items;
        return items.length ? items : null;
      }, 'printer reported by agent');
      expect(printers[0]).toMatchObject({ name: 'Reception labels', kind: 'label' });
      await n().post('/api/v1/specimens/labels/print').set(as('recep')).send({ specimen_ids: [order.specimens[0].id], printer_id: printers[0].id }).expect(201);
      const zpl = await waitFor(async () => printed.find((p) => p.includes(order.specimens[0].accession_no)), 'label at the printer');
      expect(zpl).toMatch(/^\^XA/);
      expect(zpl).toContain(`^BCN,64,N,N,N^FD${order.specimens[0].accession_no}^FS`);
      expect(zpl).toContain('Analyzer');
      expect(zpl.trim().endsWith('^XZ')).toBe(true);
    });

    it('keeps messages on disk while the branch server is unreachable and delivers them after a restart (INS-009)', async () => {
      const { order, accession } = await specimenFor(['GLUF']);
      const { dir } = await enrolledAgent('Spool test agent');
      const port = await freePort();
      const config = { data_dir: dir, forward_interval_ms: 100, analyzers: [{ code: 'C111', protocol: 'astm', transport: { type: 'tcp-server', port, host: '127.0.0.1' } }] };
      // The branch server is unreachable: the message waits in the agent's SQLite spool.
      const cut = await startAgent({ ...config, node: { url: 'https://127.0.0.1:1' } });
      await astmSend(port, ['H|\\^&|||c111', 'P|1', `O|1|${accession('GLUF')}||^^^401`, 'R|1|^^^401|77|mg/dL||N||F', 'L|1|N']);
      await waitFor(async () => { const st = await cut.status(); return st.queued === 1 && st.last_error; }, 'message queued while unreachable');
      await cut.stop(); // on Windows an abrupt stop: the spool must survive it

      const back = await startAgent({ ...config, node: { url: agentUrl } });
      await waitFor(async () => (await back.status()).queued === 0, 'spool drained');
      await back.stop();
      const r = await waitFor(async () => ((await resultsOf(order.id, 'GLUF')).GLU ? resultsOf(order.id, 'GLUF') : null), 'delivered result');
      expect(r.GLU.value_numeric).toBe(77);
    });

    /** One request to the agent port, presenting the given client certificate (or none). */
    const agentPost = (path: string, body: unknown, dir?: string) => new Promise<number>((done, fail) => {
      const req = httpsRequest(`${agentUrl}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, rejectUnauthorized: false,
        ...(dir ? { key: readFileSync(join(dir, 'agent.key')), cert: readFileSync(join(dir, 'agent.crt')) } : {}),
      }, (res) => { res.resume(); done(res.statusCode!); });
      req.once('error', fail);
      req.end(JSON.stringify(body));
    });
    const probe = { message_id: '01930000-0000-7000-8000-00000000aaaa', analyzer_code: 'C111', protocol: 'astm', raw: 'H|\\^&', received_at: new Date().toISOString() };

    it('agents authenticate only with a certificate from this node (INS-001)', async () => {
      const { id, dir } = await enrolledAgent('Spare');
      const list = (await n().get('/api/v1/instruments/agents').set(as('owner')).expect(200)).body.items;
      expect(list.find((x: { id: string }) => x.id === id)).toMatchObject({ enrolled: true, status: 'active', awaiting_enrollment: false });
      expect(await agentPost('/api/v1/instruments/print-jobs/claim', { printers: [] }, dir)).toBe(200);
      // No certificate, or plain HTTP with a header: refused.
      expect(await agentPost('/api/v1/instruments/messages', probe)).toBe(401);
      await api(node.app).post('/api/v1/instruments/messages').set('authorization', 'Agent anything').send(probe).expect(401);
      // Re-enrolment ends the old certificate; the new code works once.
      await n().post('/api/v1/auth/reauth').set(as('owner')).send({ password: PASSWORD }).expect(204);
      const again = (await n().post(`/api/v1/instruments/agents/${id}/enrollment`).set(as('owner')).expect(201)).body;
      expect(await agentPost('/api/v1/instruments/print-jobs/claim', { printers: [] }, dir)).toBe(401);
      const dir2 = mkdtempSync(join(tmpdir(), 'agent-data-'));
      await enrollAgent(agentUrl, again.enrollment_code, dir2);
      await expect(enrollAgent(agentUrl, again.enrollment_code, mkdtempSync(join(tmpdir(), 'agent-data-')))).rejects.toThrow();
      expect(await agentPost('/api/v1/instruments/print-jobs/claim', { printers: [] }, dir2)).toBe(200);
      // A code that pins another CA: the agent stops before sending anything.
      const wrongPin = again.enrollment_code.replace(/\.[0-9a-f]{64}$/, '.' + '0'.repeat(64));
      await expect(enrollAgent(agentUrl, wrongPin, mkdtempSync(join(tmpdir(), 'agent-data-')))).rejects.toThrow(/not the branch server named in the enrolment code/);
      // Revoked: refused.
      await n().post(`/api/v1/instruments/agents/${id}/revoke`).set(as('owner')).expect(204);
      expect(await agentPost('/api/v1/instruments/print-jobs/claim', { printers: [] }, dir2)).toBe(401);
      // The node keeps only the certificate's fingerprint; keys stay on the agent's computer.
      expect(await scalar(nodeDb.ownerUrl, "select count(*) as n from agent where id = $1 and cert_fingerprint like '%:%' and secret_hash is null", [id])).toBe(1);
    });
  });

  it('imported results reach the cloud like any other', async () => {
    node.worker.useTransport(fetch);
    expect((await node.worker.syncUntilIdle()).error).toBeUndefined();
    expect(await scalar(db().ownerUrl, `select count(*) as n from result_version where source = 'analyzer'`)).toBe(
      await scalar(nodeDb.ownerUrl, `select count(*) as n from result_version where source = 'analyzer'`),
    );
  });
});

async function scalarText(url: string, sql: string, params: unknown[]): Promise<string> {
  const { Client } = await import('pg');
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return String((await c.query(sql, params)).rows[0].n);
  } finally {
    await c.end();
  }
}
