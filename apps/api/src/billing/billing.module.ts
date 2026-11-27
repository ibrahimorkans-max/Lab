import { Global, Module } from '@nestjs/common';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { ShiftsController } from './shifts.controller';
import { ShiftsService } from './shifts.service';

@Global()
@Module({ controllers: [BillingController, ShiftsController], providers: [BillingService, ShiftsService], exports: [BillingService, ShiftsService] })
export class BillingModule {}
