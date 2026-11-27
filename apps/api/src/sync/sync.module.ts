import { Global, Module } from '@nestjs/common';
import { ChangeLogService } from './change-log.service';
import { IngestService } from './ingest.service';
import { NodesController } from './nodes.controller';
import { ProbeService } from './probe.service';
import { ProbesController } from './probes.controller';
import { ProtocolController } from './protocol.controller';
import { ReferenceService } from './reference';
import { SyncCenterController } from './sync-center.controller';
import { SyncWorkerService } from './sync-worker.service';

@Global()
@Module({
  controllers: [ProtocolController, NodesController, SyncCenterController, ProbesController],
  providers: [ChangeLogService, ReferenceService, IngestService, ProbeService, SyncWorkerService],
  exports: [ChangeLogService, ReferenceService, SyncWorkerService],
})
export class SyncModule {}
