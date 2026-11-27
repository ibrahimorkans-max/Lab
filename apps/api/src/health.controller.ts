import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { Public } from './auth/auth.decorators';
import { APP_CONFIG, AppConfig } from './config/config';
import { DbService } from './db/db.service';

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DbService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Public()
  @Get()
  async health() {
    try {
      await this.db.pool.query('select 1');
    } catch {
      throw new ServiceUnavailableException({ code: 'database_unavailable', message: 'Database is unreachable' });
    }
    return { ok: true, mode: this.config.deploymentMode, node_id: this.config.nodeId, server_time: new Date().toISOString() };
  }
}
