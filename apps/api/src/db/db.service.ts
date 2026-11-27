import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, types } from 'pg';
import { APP_CONFIG, AppConfig } from '../config/config';

// A calendar date has no time zone: keep it as 'YYYY-MM-DD' instead of a local-midnight
// Date, which would turn into the previous day in UTC east of Greenwich when it travels.
types.setTypeParser(1082, (v: string) => v);

export type Tx = PoolClient;

/**
 * All tenant data access goes through `tx(tenantId, fn)`: one transaction with
 * `app.tenant_id` set locally, so PostgreSQL RLS confines every statement to
 * that tenant. The pool connects as `lims_app`, which cannot bypass RLS.
 */
@Injectable()
export class DbService implements OnModuleDestroy {
  readonly pool: Pool;

  private readonly log = new Logger('Database');

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.pool = new Pool({ connectionString: config.databaseUrl, max: 20 });
    // When PostgreSQL restarts or drops connections, idle clients emit 'error'. Unhandled,
    // that would crash the whole server; the pool already discards the broken client and
    // opens a new one on the next request, so we only log it.
    this.pool.on('error', (err) => this.log.warn(`Idle database connection lost: ${err.message}`));
  }

  async tx<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  /** Maps a tenant slug to its id without any tenant context (login, refresh). */
  async resolveTenant(slug: string): Promise<string | null> {
    const { rows } = await this.pool.query('select app_resolve_tenant($1) as id', [slug]);
    return rows[0]?.id ?? null;
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
