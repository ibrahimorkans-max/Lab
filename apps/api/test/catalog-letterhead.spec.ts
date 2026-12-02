import { INestApplication } from '@nestjs/common';
import { api, bearer, db, Lab, PASSWORD, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, nodeLogin, NodeHandle, scalar, startNode } from './sync-harness';

/** CAT-009 (catalog from Excel/CSV) and RPT-008 (the lab's own letterhead on reports). */
describe('Catalog import and report letterhead', () => {
  let cloud: INestApplication;
  let lab: Lab;
  const c = () => api(cloud);
  const owner = () => bearer(lab.token);
  const binary = (res: { on: (e: string, f: (c?: Buffer) => void) => void }, done: (e: Error | null, b: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (x) => chunks.push(x as Buffer));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  };
  const draftVersion = async () => (await c().get('/api/v1/catalog/draft').set(owner()).expect(200)).body.version as number;

  beforeAll(async () => {
    cloud = await startApp();
    lab = await signupLab(cloud, 'cat');
  }, 60_000);

  afterAll(async () => {
    await cloud?.close();
  });

  describe('importing the catalog (CAT-009)', () => {
    it('the starter spreadsheet imports cleanly: every category, subcategory, test, panel and price', async () => {
      const file = await c().get('/api/v1/catalog/export?source=starter&format=xlsx').set(owner()).buffer(true).parse(binary).expect(200);
      expect(file.headers['content-type']).toContain('spreadsheetml');
      const base64 = (file.body as Buffer).toString('base64');
      const check = (await c().post('/api/v1/catalog/import').set(owner()).send({ filename: 'starter-catalog.xlsx', base64, mode: 'merge', dry_run: true }).expect(200)).body;
      expect(check).toMatchObject({ saved: false, problem_count: 0, catalog_errors: [] });
      expect(check.summary).toMatchObject({ categories: 6, tests: 87, panels: 8 });
      expect(check.summary.subcategories).toBeGreaterThanOrEqual(20);

      const done = (await c().post('/api/v1/catalog/import').set(owner()).set('If-Match', `"${await draftVersion()}"`)
        .send({ filename: 'starter-catalog.xlsx', base64, mode: 'merge', dry_run: false }).expect(200)).body;
      expect(done.saved).toBe(true);
      await c().post('/api/v1/auth/reauth').set(owner()).send({ password: PASSWORD }).expect(204);
      await c().post('/api/v1/catalog/publish').set(owner()).send({ notes: 'Starter catalog imported' }).expect(201);
      const cat = (await c().get('/api/v1/catalog').set(owner()).expect(200)).body;
      expect(cat.tests).toHaveLength(87);
      expect(cat.tests.find((t: { code: string }) => t.code === 'GGT')).toMatchObject({ department: 'CHEM', subcategory: 'Liver function' });
      expect(cat.departments.map((d: { name: string }) => d.name)).toEqual(expect.arrayContaining(['Microbiology', 'Histopathology and Cytology']));
    });

    it('a CSV with mistakes is reported row by row and nothing is saved', async () => {
      const csv = [
        'kind,category,subcategory,test_code,test_name,sample_type,container,price,parameter_code,parameter_name,result_type,unit,low,high',
        'test,Clinical Chemistry,Liver,ZINC,Zinc,Serum,SST (gold),1500,ZN,Zinc,number,µg/dL,60,abc',
        'test,,,,,,,,,,,,,',
        'test,Clinical Chemistry,Liver,NOCAT2,,Serum,SST,1,,,,,,',
        'test,Serology,,WIDALX,Widal,Serum,SST,1,WX,Widal,choice,,1,2',
      ].join('\n');
      const base64 = Buffer.from(csv).toString('base64');
      const r = (await c().post('/api/v1/catalog/import').set(owner()).send({ filename: 'tests.csv', base64, mode: 'merge', dry_run: true }).expect(200)).body;
      const msgs = r.problems.map((p: { row: number; message: string }) => `${p.row}: ${p.message}`);
      expect(msgs).toEqual(expect.arrayContaining([
        expect.stringMatching(/^2: ZINC\/ZN: high "abc" is not a number/), expect.stringMatching(/^4: NOCAT2: test_name is empty/),
        expect.stringMatching(/^5: WIDALX\/WX: only number results have reference ranges/),
      ]));
      const before = await draftVersion();
      const refused = await c().post('/api/v1/catalog/import').set(owner()).send({ filename: 'tests.csv', base64, mode: 'merge', dry_run: false }).expect(400);
      expect(refused.body.code).toBe('import_invalid');
      expect(await draftVersion()).toBe(before);
    });

    it('a small CSV can add tests, with a semicolon separator and panels', async () => {
      const csv = [
        'kind;category;category_code;subcategory;test_code;test_name;sample_type;container;price;parameter_code;parameter_name;result_type;unit;sex;low;high;tests',
        'test;Clinical Chemistry;CHEM;Minerals;ZN;Zinc;Serum;SST (gold);1500;ZNV;Zinc;number;µg/dL;M;70;120;',
        'test;;;;ZN;;;;;ZNV;;;;F;60;110;',
        'panel;;;;MINP;Minerals panel;;;3000;;;;;;;;ZN, CA',
      ].join('\r\n');
      const r = (await c().post('/api/v1/catalog/import').set(owner()).set('If-Match', `"${await draftVersion()}"`)
        .send({ filename: 'minerals.csv', base64: Buffer.from(csv).toString('base64'), mode: 'merge', dry_run: false }).expect(200)).body;
      expect(r).toMatchObject({ saved: true, problem_count: 0 });
      expect(r.summary).toMatchObject({ new_tests: 1, tests: 88 });
      const draft = (await c().get('/api/v1/catalog/draft').set(owner()).expect(200)).body.doc;
      expect(draft.tests.find((t: { code: string }) => t.code === 'ZN').parameters[0].intervals).toEqual([{ sex: 'M', low: 70, high: 120 }, { sex: 'F', low: 60, high: 110 }]);
      expect(draft.profiles.find((p: { code: string }) => p.code === 'MINP')).toEqual({ code: 'MINP', name: 'Minerals panel', tests: ['ZN', 'CA'] });
      expect(draft.prices.find((p: { code: string }) => p.code === 'MINP')).toMatchObject({ kind: 'profile', amount_minor: 300000 });
      // A stale draft version is refused.
      await c().post('/api/v1/catalog/import').set(owner()).set('If-Match', '"1"')
        .send({ filename: 'minerals.csv', base64: Buffer.from(csv).toString('base64'), mode: 'merge', dry_run: false }).expect(409);
    });
  });

  describe('the lab\'s letterhead (RPT-008)', () => {
    let node: NodeHandle;
    let nodeDb: { appUrl: string; ownerUrl: string };
    const design = {
      margin: 14, hide_lab_block: true, watermark: null,
      header: { height: 34, elements: [
        { id: 'a', type: 'box', x: 0, y: 0, w: 210, h: 8, fill: '#1f4e8c' },
        { id: 'b', type: 'text', x: 14, y: 10, w: 182, h: 12, text: '{{lab_name}}', size: 20, bold: true, color: '#1f4e8c', align: 'center' },
        { id: 'c', type: 'text', x: 14, y: 22, w: 182, h: 6, text: '{{branch_name}} · {{phone}}', size: 9, color: '#444444', align: 'center' },
      ] },
      footer: { height: 12, elements: [{ id: 'd', type: 'text', x: 14, y: 2, w: 182, h: 6, text: 'LETTERHEAD-FOOTER-MARK page {{page}}', size: 8, align: 'center' }] },
    };

    beforeAll(async () => {
      const roles = (await c().get('/api/v1/roles').set(owner())).body.items as { id: string; name: string }[];
      for (const [u, r] of [['recep', 'Receptionist'], ['phleb', 'Phlebotomist'], ['tech', 'Laboratory Technician'], ['tech2', 'Laboratory Technician'], ['path', 'Pathologist']]) {
        await c().post('/api/v1/users').set(owner()).send({ username: u, display_name: u, qualification: 'MBBS', password: 'staff-password-1', roles: [{ role_id: roles.find((x) => x.name === r)!.id, branch_ids: [lab.branchId] }] }).expect(201);
      }
      nodeDb = await createDatabase('lhnode');
      node = await startNode(await enrollNode(cloud, lab), nodeDb.appUrl);
      node.worker.useTransport(fetch);
      await node.worker.syncUntilIdle();
    }, 90_000);

    afterAll(async () => {
      await node?.app.close();
    });

    it('refuses a broken design, previews a good one, and makes it the one in use', async () => {
      const bad = await c().post('/api/v1/letterheads').set(owner()).send({ name: 'Bad', design: { ...design, header: { ...design.header, elements: [{ id: 'x', type: 'text', x: 0, y: 0, w: 10, h: 5, color: 'red' }] } } }).expect(400);
      expect(bad.body.code).toBe('invalid_design');
      const img = await c().post('/api/v1/letterheads').set(owner()).send({ name: 'Bad image', design: { ...design, watermark: { src: 'data:image/svg+xml;base64,PHN2Zz4=', opacity: 0.1, width: 100 } } }).expect(400);
      expect(img.body.detail).toMatch(/PNG, JPEG or WebP/);

      const preview = await c().post('/api/v1/letterheads/preview').set(owner()).send({ design }).buffer(true).parse(binary).expect(200);
      expect(preview.headers['content-type']).toBe('application/pdf');
      expect((preview.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

      const lh = (await c().post('/api/v1/letterheads').set(owner()).send({ name: 'Main letterhead', design, preprinted_paper: true }).expect(201)).body;
      expect(lh).toMatchObject({ active: false, version: 1 });
      const second = (await c().post('/api/v1/letterheads').set(owner()).send({ name: 'Old style', design }).expect(201)).body;
      await c().post(`/api/v1/letterheads/${second.id}/activate`).set(owner()).expect(200);
      const on = (await c().post(`/api/v1/letterheads/${lh.id}/activate`).set(owner()).expect(200)).body;
      expect(on.active).toBe(true);
      const all = (await c().get('/api/v1/letterheads').set(owner()).expect(200)).body.items;
      expect(all.filter((x: { active: boolean }) => x.active).map((x: { id: string }) => x.id)).toEqual([lh.id]);
      // Saving needs the current version.
      await c().put(`/api/v1/letterheads/${lh.id}`).set(owner()).set('If-Match', '"1"').send({ name: 'Main letterhead', design, preprinted_paper: true }).expect(409);
    });

    it('reports issued on the branch server carry the letterhead, and a copy for pre-printed paper', async () => {
      await node.worker.syncUntilIdle();
      expect(await scalar(nodeDb.ownerUrl, 'select count(*) as n from letterhead where active')).toBe(1);
      const t: Record<string, string> = {};
      for (const u of ['recep', 'phleb', 'tech', 'tech2', 'path']) t[u] = await nodeLogin(node, lab.slug, u, 'staff-password-1');
      const n = () => api(node.app);
      const p = (await n().post('/api/v1/patients').set(bearer(t.recep)).send({ given_name: 'Letter', family_name: 'Head', sex: 'F', birth_date: '1990-01-01', confirm_not_duplicate: true }).expect(201)).body;
      const o = (await n().post('/api/v1/orders').set(bearer(t.recep)).send({ patient_id: p.id, items: ['GLUF'], priority: 'routine' }).expect(201)).body;
      const s = o.specimens[0];
      await n().post(`/api/v1/specimens/${s.id}/collect`).set(bearer(t.phleb)).send({ accession: s.accession_no }).expect(200);
      await n().post('/api/v1/specimens/receive').set(bearer(t.tech)).send({ accession: s.accession_no }).expect(200);
      await n().post(`/api/v1/order-items/${o.items[0].id}/results`).set(bearer(t.tech)).send({ values: { GLU: 88 } }).expect(200);
      await n().post(`/api/v1/order-items/${o.items[0].id}/verify`).set(bearer(t.tech2)).expect(200);
      const rep = (await n().post(`/api/v1/orders/${o.id}/report`).set(bearer(t.path)).send({}).expect(201)).body;
      expect(rep.template_version).toMatch(/\+letterhead:/);
      const versions = (await n().get(`/api/v1/orders/${o.id}/report`).set(bearer(t.path)).expect(200)).body.versions;
      expect(versions[0].has_plain_copy).toBe(true);
      const main = await n().get(`/api/v1/reports/versions/${rep.id}/pdf`).set(bearer(t.path)).buffer(true).parse(binary).expect(200);
      const plain = await n().get(`/api/v1/reports/versions/${rep.id}/pdf?variant=plain`).set(bearer(t.path)).buffer(true).parse(binary).expect(200);
      expect((main.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
      expect((plain.body as Buffer).length).toBeLessThan((main.body as Buffer).length);
      // Both copies reach the cloud with the report.
      await node.worker.syncUntilIdle();
      expect(await scalar(db().ownerUrl, 'select count(*) as n from report_version where id = $1 and pdf_plain is not null', [rep.id])).toBe(1);
    }, 120_000);
  });
});
