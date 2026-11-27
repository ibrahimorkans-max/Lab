import { Body, Controller, ForbiddenException, Get, Headers, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { IsInt, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { Auth, AuthContext, RequirePermission } from '../auth/auth.decorators';
import { requireIfMatch } from '../common/if-match';
import { ProbeService } from './probe.service';

class CreateProbeDto {
  @IsUUID() branch_id: string;
  @IsString() @Length(1, 200) label: string;
  @IsOptional() @IsInt() counter?: number;
}

class UpdateProbeDto {
  @IsOptional() @IsString() @Length(1, 200) label?: string;
  @IsOptional() @IsInt() counter?: number;
}

/** Sync probe: write a record here, watch it arrive on the other side. */
@Controller('sync/probes')
export class ProbesController {
  constructor(private readonly probes: ProbeService) {}

  @Get()
  @RequirePermission('sync:read')
  list(@Auth() a: AuthContext) {
    return this.probes.list(a.tenantId).then((items) => ({ items }));
  }

  @Post()
  @RequirePermission('sync:resolve')
  create(@Auth() a: AuthContext, @Body() dto: CreateProbeDto) {
    if (!a.allows('sync:resolve', dto.branch_id)) {
      throw new ForbiddenException({ code: 'permission_denied', message: 'Missing permission sync:resolve for this branch' });
    }
    return this.probes.create(a.tenantId, a.userId, dto.branch_id, dto.label, dto.counter ?? 0);
  }

  @Patch(':id')
  @RequirePermission('sync:resolve')
  update(
    @Auth() a: AuthContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() dto: UpdateProbeDto,
  ) {
    return this.probes.update(a.tenantId, id, requireIfMatch(ifMatch), dto);
  }
}
