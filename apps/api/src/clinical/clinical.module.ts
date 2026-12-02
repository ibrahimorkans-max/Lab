import { Global, Module } from '@nestjs/common';
import { CatalogService } from './catalog.service';
import {
  CatalogController,
  OrdersController,
  PatientsController,
  ReportsController,
  ResultsController,
  SpecimensController,
} from './clinical.controllers';
import { LetterheadsController } from './letterheads.controller';
import { OrdersService } from './orders.service';
import { PatientsService } from './patients.service';
import { PdfRenderer } from './pdf-renderer';
import { ReportsService } from './reports.service';
import { ResultsService } from './results.service';
import { SpecimensService } from './specimens.service';

@Global()
@Module({
  controllers: [CatalogController, PatientsController, OrdersController, SpecimensController, ResultsController, ReportsController, LetterheadsController],
  providers: [CatalogService, PatientsService, OrdersService, SpecimensService, ResultsService, ReportsService, PdfRenderer],
  exports: [CatalogService, ResultsService, OrdersService, SpecimensService, PatientsService],
})
export class ClinicalModule {}
