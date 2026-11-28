import { DynamicModule, Global, Module } from '@nestjs/common';
import { AuditController } from './audit/audit.controller';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { BranchesController } from './branches/branches.controller';
import { APP_CONFIG, AppConfig } from './config/config';
import { DbModule } from './db/db.module';
import { HealthController } from './health.controller';
import { SyncModule } from './sync/sync.module';
import { ClinicalModule } from './clinical/clinical.module';
import { BillingModule } from './billing/billing.module';
import { InstrumentsModule } from './instruments/instruments.module';
import { InventoryModule } from './inventory/inventory.module';
import { AppointmentsModule } from './appointments/appointments.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PortalModule } from './portal/portal.module';
import { TenancyController } from './tenancy/tenancy.controller';
import { TenancyService } from './tenancy/tenancy.service';
import { RolesController } from './users/roles.controller';
import { UsersController } from './users/users.controller';

@Global()
@Module({})
class ConfigModule {
  static forRoot(config: AppConfig): DynamicModule {
    return { module: ConfigModule, providers: [{ provide: APP_CONFIG, useValue: config }], exports: [APP_CONFIG] };
  }
}

@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [ConfigModule.forRoot(config), DbModule, AuditModule, AuthModule, SyncModule, ClinicalModule, BillingModule, InstrumentsModule, InventoryModule, AppointmentsModule, NotificationsModule, PortalModule],
      controllers: [HealthController, TenancyController, BranchesController, UsersController, RolesController, AuditController],
      providers: [TenancyService],
    };
  }
}
