import { Injectable } from '@nestjs/common';
import { Tx } from '../db/db.service';
import { AggregateHandler, ApplyOutcome } from './aggregates';
import { ChangeLogService } from './change-log.service';
import { ChangeEnvelope } from './envelope';

/**
 * Reference data is owned by the cloud (spec 11.1) and copied to every node of the
 * tenant through the pull feed, so users can log in and be authorized offline
 * (SYN-030). Each event carries a full snapshot; nodes overwrite in feed order.
 */
interface RefTable {
  table: string;
  columns: string[];
  json?: string[];
  /** Never changes once written (catalog versions): insert once, ignore repeats. */
  immutable?: boolean;
}

const REF_TABLES: Record<string, RefTable> = {
  tenant: {
    table: 'tenant',
    columns: ['id', 'name', 'slug', 'country', 'currency', 'timezone', 'subscription_state', 'trial_ends_at', 'settings', 'version', 'created_at'],
    json: ['settings'],
  },
  branch: {
    table: 'branch',
    columns: ['id', 'tenant_id', 'code', 'name', 'kind', 'parent_branch_id', 'address', 'phone', 'timezone', 'version', 'created_at', 'created_by'],
    json: ['address'],
  },
  role: {
    table: 'role',
    columns: ['id', 'tenant_id', 'name', 'description', 'permissions', 'is_template', 'version', 'created_at'],
  },
  // Login counters and lockouts stay local to each node and are never overwritten.
  app_user: {
    table: 'app_user',
    columns: ['id', 'tenant_id', 'username', 'email', 'display_name', 'qualification', 'password_hash', 'mfa_secret',
      'mfa_enabled', 'status', 'version', 'created_at', 'created_by'],
  },
  catalog_version: {
    table: 'catalog_version',
    columns: ['id', 'tenant_id', 'number', 'doc', 'published_at', 'published_by', 'notes'],
    json: ['doc'],
    immutable: true,
  },
  // INV-001: one item master for the tenant; each branch keeps its own stock.
  inv_item: {
    table: 'inv_item',
    columns: ['id', 'tenant_id', 'code', 'name', 'kind', 'unit', 'pack_size', 'default_min', 'default_reorder', 'levels', 'consumption', 'status',
      'version', 'created_at', 'created_by'],
    json: ['levels', 'consumption'],
  },
  // RPT-008: report letterheads, designed in the cloud.
  letterhead: {
    table: 'letterhead',
    columns: ['id', 'tenant_id', 'branch_id', 'name', 'design', 'preprinted_paper', 'active', 'version', 'updated_by', 'created_at', 'updated_at'],
    json: ['design'],
  },
  // A visit asked for in the portal (cloud); the branch's node books it (APT-001).
  booking_request: {
    table: 'booking_request',
    columns: ['id', 'tenant_id', 'branch_id', 'account_id', 'patient_id', 'starts_at', 'tests', 'notes', 'version', 'created_at'],
    immutable: true,
  },
};

export type ReferenceAggregate = keyof typeof REF_TABLES | 'user_roles';

@Injectable()
export class ReferenceService {
  constructor(private readonly changes: ChangeLogService) {}

  /** Cloud: publish the current snapshot of a reference record to the tenant's nodes. */
  async publish(tx: Tx, tenantId: string, aggregate: ReferenceAggregate, id: string): Promise<void> {
    let payload: Record<string, unknown>;
    if (aggregate === 'user_roles') {
      const { rows } = await tx.query(
        `select role_id, all_branches, branch_ids, department_ids, valid_from, valid_until, granted_by, granted_at
           from user_role where user_id = $1 order by role_id`,
        [id],
      );
      payload = { user_id: id, grants: rows };
    } else {
      const t = REF_TABLES[aggregate];
      const { rows } = await tx.query(`select ${t.columns.join(', ')} from ${t.table} where id = $1`, [id]);
      if (!rows[0]) return;
      payload = rows[0];
    }
    await this.changes.append(tx, {
      tenantId, aggregate, aggregateId: id, type: `${aggregate}.upserted`, baseVersion: null, newVersion: null, payload,
    });
  }

  /**
   * Publishes every reference record of the tenant, in dependency order. Run when
   * a node registers, so a new node gets a complete copy even for data that
   * existed before it (or before sync existed).
   */
  async publishSnapshot(tx: Tx, tenantId: string): Promise<void> {
    await this.publish(tx, tenantId, 'tenant', tenantId);
    const ids = async (sql: string) => (await tx.query(sql)).rows.map((r) => r.id as string);
    for (const id of await ids('select id from branch order by parent_branch_id nulls first, created_at')) await this.publish(tx, tenantId, 'branch', id);
    for (const id of await ids('select id from role order by created_at')) await this.publish(tx, tenantId, 'role', id);
    const users = await ids('select id from app_user order by created_at');
    for (const id of users) await this.publish(tx, tenantId, 'app_user', id);
    for (const id of users) await this.publish(tx, tenantId, 'user_roles', id);
    for (const id of await ids('select id from catalog_version order by number')) await this.publish(tx, tenantId, 'catalog_version', id);
    for (const id of await ids('select id from inv_item order by created_at')) await this.publish(tx, tenantId, 'inv_item', id);
    for (const id of await ids('select id from letterhead order by created_at')) await this.publish(tx, tenantId, 'letterhead', id);
    for (const id of await ids(
      `select r.id from booking_request r where r.starts_at > now() and not exists (select 1 from appointment a where a.booking_request_id = r.id) order by r.created_at`,
    )) await this.publish(tx, tenantId, 'booking_request', id);
  }
}

const refHandler = (aggregate: string): AggregateHandler => ({
  aggregate,
  nodeWritable: false,
  async apply(tx: Tx, e: ChangeEnvelope): Promise<ApplyOutcome> {
    if (aggregate === 'user_roles') {
      const grants = (e.payload.grants as Record<string, unknown>[]) ?? [];
      await tx.query('delete from user_role where user_id = $1', [e.aggregate_id]);
      for (const g of grants) {
        await tx.query(
          `insert into user_role (tenant_id, user_id, role_id, all_branches, branch_ids, department_ids, valid_from, valid_until, granted_by, granted_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [e.tenant_id, e.aggregate_id, g.role_id, g.all_branches, g.branch_ids, g.department_ids, g.valid_from, g.valid_until, g.granted_by, g.granted_at],
        );
      }
      return { kind: 'applied' };
    }
    const t = REF_TABLES[aggregate];
    const values = t.columns.map((c) => (t.json?.includes(c) ? JSON.stringify(e.payload[c] ?? null) : e.payload[c] ?? null));
    const updates = t.columns.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ');
    await tx.query(
      `insert into ${t.table} (${t.columns.join(', ')}) values (${t.columns.map((_, i) => `$${i + 1}`).join(', ')})
       on conflict (id) do ${t.immutable ? 'nothing' : `update set ${updates}`}`,
      values,
    );
    return { kind: 'applied' };
  },
});

export const referenceAggregates: AggregateHandler[] = [...Object.keys(REF_TABLES), 'user_roles'].map(refHandler);
