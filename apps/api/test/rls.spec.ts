import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { newId } from '../src/common/ids';
import { appRoleClient, Lab, signupLab, startApp } from './harness';

/** TEN-001: isolation enforced by PostgreSQL itself, below the API. */
describe('Row-level security (database layer)', () => {
  let app: INestApplication;
  let a: Lab;
  let b: Lab;
  let c: Client;

  beforeAll(async () => {
    app = await startApp();
    a = await signupLab(app, 'rls-a');
    b = await signupLab(app, 'rls-b');
    c = await appRoleClient();
  });
  afterAll(async () => {
    await c.end();
    await app.close();
  });

  async function asTenant<T>(tenantId: string | null, fn: () => Promise<T>): Promise<T> {
    await c.query('begin');
    try {
      if (tenantId) await c.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
      return await fn();
    } finally {
      await c.query('rollback');
    }
  }

  const tables = ['tenant', 'branch', 'app_user', 'role', 'user_role', 'auth_session', 'audit_event'];

  it.each(tables)('%s: no rows are visible without a tenant context', async (t) => {
    const { rows } = await asTenant(null, () => c.query(`select count(*)::int as n from ${t}`));
    expect(rows[0].n).toBe(0);
  });

  const syncTables = [
    'change_event', 'tenant_feed', 'node', 'node_sync_state', 'sync_conflict', 'sync_probe',
    'catalog_draft', 'catalog_version', 'number_sequence', 'patient', 'lab_order', 'order_item', 'specimen', 'specimen_item',
    'result', 'result_version', 'critical_result', 'report', 'report_version',
    'invoice', 'invoice_line', 'payment', 'refund', 'credit_note',
    'agent', 'analyzer', 'instrument_message', 'printer', 'print_job',
    'cash_shift', 'shift_adjustment', 'expense', 'inv_item', 'stock_lot', 'stock_movement', 'purchase_order', 'purchase_order_line', 'goods_receipt',
    'appointment_schedule', 'appointment', 'appointment_event',
    'notification_request', 'notification_template', 'notification_delivery', 'notification_attempt', 'patient_preference',
    'portal_account', 'portal_otp', 'portal_session', 'report_link', 'booking_request', 'letterhead',
  ];

  it.each(syncTables)('%s: no rows are visible without a tenant context', async (t) => {
    const { rows } = await asTenant(null, () => c.query(`select count(*)::int as n from ${t}`));
    expect(rows[0].n).toBe(0);
  });

  it.each(['change_event', 'tenant_feed'])('%s: tenant A sees only its own rows', async (t) => {
    const { rows } = await asTenant(a.tenantId, () => c.query(`select distinct tenant_id as tid from ${t}`));
    expect(rows.map((r) => r.tid)).toEqual([a.tenantId]);
  });

  it.each(tables)('%s: tenant A sees only its own rows', async (t) => {
    const col = t === 'tenant' ? 'id' : 'tenant_id';
    const { rows } = await asTenant(a.tenantId, () => c.query(`select distinct ${col} as tid from ${t}`));
    expect(rows.map((r) => r.tid)).toEqual([a.tenantId]);
  });

  it('rejects inserting a row for another tenant', async () => {
    await expect(
      asTenant(a.tenantId, () =>
        c.query(`insert into branch (id, tenant_id, code, name, kind) values ($1, $2, 'EVIL', 'x', 'lab')`, [newId(), b.tenantId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('cannot move a row to another tenant by update', async () => {
    const res = await asTenant(a.tenantId, () =>
      c.query('update branch set tenant_id = $1 where id = $2', [b.tenantId, a.branchId]).catch((e: Error) => e),
    );
    expect(res).toBeInstanceOf(Error);
    expect((res as Error).message).toMatch(/row-level security/);
  });

  it('cannot update or delete another tenant\'s rows (they are invisible)', async () => {
    const upd = await asTenant(a.tenantId, () => c.query(`update branch set name = 'hacked' where id = $1`, [b.branchId]));
    expect(upd.rowCount).toBe(0);
    const del = await asTenant(a.tenantId, () => c.query('delete from user_role where tenant_id = $1', [b.tenantId]));
    expect(del.rowCount).toBe(0);
  });

  it.each(['catalog_version', 'result_version', 'report_version', 'payment', 'refund', 'credit_note'])('%s is append-only for the runtime role', async (t) => {
    await expect(asTenant(a.tenantId, () => c.query(`update ${t} set id = id`))).rejects.toThrow(/permission denied/);
    await expect(asTenant(a.tenantId, () => c.query(`delete from ${t}`))).rejects.toThrow(/permission denied/);
  });

  it('the runtime role cannot change or delete audit events', async () => {
    await expect(asTenant(a.tenantId, () => c.query(`update audit_event set action = 'x'`))).rejects.toThrow(/permission denied/);
    await expect(asTenant(a.tenantId, () => c.query('delete from audit_event'))).rejects.toThrow(/permission denied/);
  });

  it('the runtime role cannot disable RLS or bypass it', async () => {
    const { rows } = await c.query(`select rolbypassrls, rolsuper from pg_roles where rolname = current_user`);
    expect(rows[0]).toEqual({ rolbypassrls: false, rolsuper: false });
    await expect(c.query('alter table branch disable row level security')).rejects.toThrow(/must be owner/);
  });

  it('app_resolve_tenant reveals only the id for a slug', async () => {
    const { rows } = await c.query('select app_resolve_tenant($1) as id', [a.slug]);
    expect(rows[0].id).toBe(a.tenantId);
    const none = await c.query('select app_resolve_tenant($1) as id', ['does-not-exist']);
    expect(none.rows[0].id).toBeNull();
  });
});
