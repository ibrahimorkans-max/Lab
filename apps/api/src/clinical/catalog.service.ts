import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ReferenceService } from '../sync/reference';
import { CatalogDoc, CatalogSnapshot, validateCatalog } from './catalog';
import { SEED_CATALOG } from './seed-catalog';

@Injectable()
export class CatalogService {
  /** Published versions never change, so they are cached by id. */
  private readonly cache = new Map<string, CatalogSnapshot>();

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
  ) {}

  /** Signup: starts the tenant with the starter catalog as draft and as version 1. */
  async seed(tx: Tx, tenantId: string, userId: string): Promise<void> {
    await tx.query('insert into catalog_draft (tenant_id, doc, updated_by) values ($1, $2, $3)', [tenantId, JSON.stringify(SEED_CATALOG), userId]);
    await this.insertVersion(tx, tenantId, userId, SEED_CATALOG, 'Starter catalog. Verify every reference interval before clinical use.');
  }

  async current(tenantId: string, tx?: Tx): Promise<CatalogSnapshot> {
    const run = async (t: Tx) => {
      const { rows } = await t.query('select id from catalog_version order by number desc limit 1');
      if (!rows[0]) throw new ConflictException({ code: 'no_catalog', message: 'No catalog has been published yet' });
      return this.byId(t, rows[0].id);
    };
    return tx ? run(tx) : this.db.tx(tenantId, run);
  }

  async byId(tx: Tx, id: string): Promise<CatalogSnapshot> {
    const hit = this.cache.get(id);
    if (hit) return hit;
    const { rows } = await tx.query('select id, number, doc, published_at from catalog_version where id = $1', [id]);
    if (!rows[0]) throw new NotFoundException({ code: 'catalog_version_not_found', message: 'Catalog version not found' });
    const snap: CatalogSnapshot = { id: rows[0].id, number: rows[0].number, published_at: new Date(rows[0].published_at).toISOString(), doc: rows[0].doc };
    this.cache.set(id, snap);
    return snap;
  }

  getDraft(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query('select doc, version, updated_at from catalog_draft where tenant_id = $1', [tenantId]);
      if (!rows[0]) throw new NotFoundException();
      return { ...rows[0], errors: validateCatalog(rows[0].doc) };
    });
  }

  /** Saves the whole draft. It may be invalid while being edited; publishing checks it. */
  saveDraft(tenantId: string, userId: string, doc: CatalogDoc, expectedVersion: number) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `update catalog_draft set doc = $2, version = version + 1, updated_at = now(), updated_by = $3
          where tenant_id = $1 and version = $4 returning version, updated_at`,
        [tenantId, JSON.stringify(doc), userId, expectedVersion],
      );
      if (!rows[0]) throw new ConflictException({ code: 'version_conflict', message: 'The draft was changed by someone else' });
      return { ...rows[0], errors: validateCatalog(doc) };
    });
  }

  /** Freezes the draft as the next catalog version and sends it to every node. */
  publish(tenantId: string, userId: string, notes: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query('select doc from catalog_draft where tenant_id = $1 for update', [tenantId]);
      if (!rows[0]) throw new NotFoundException();
      const errors = validateCatalog(rows[0].doc);
      if (errors.length) throw new BadRequestException({ code: 'catalog_invalid', message: 'The draft has errors', errors });
      const version = await this.insertVersion(tx, tenantId, userId, rows[0].doc, notes);
      await this.audit.record(tx, { tenantId, userId, action: 'catalog.publish', recordType: 'catalog_version', recordId: version.id, after: { number: version.number }, reason: notes });
      return version;
    });
  }

  private async insertVersion(tx: Tx, tenantId: string, userId: string, doc: CatalogDoc, notes: string) {
    const { rows } = await tx.query(
      `insert into catalog_version (id, tenant_id, number, doc, published_at, published_by, notes)
       values ($1, $2, coalesce((select max(number) from catalog_version), 0) + 1, $3, now(), $4, $5)
       returning id, number, published_at`,
      [newId(), tenantId, JSON.stringify(doc), userId, notes],
    );
    await this.reference.publish(tx, tenantId, 'catalog_version', rows[0].id);
    return rows[0] as { id: string; number: number; published_at: string };
  }
}
