import { Body, Controller, ForbiddenException, Get, Headers, Inject, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMinSize, IsArray, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { Auth, AuthContext, OnlyIn, RequirePermission } from '../auth/auth.decorators';
import { requireIfMatch } from '../common/if-match';
import { APP_CONFIG, AppConfig } from '../config/config';
import { InventoryService, ItemInput, MANUAL_MOVEMENTS, ManualMovement } from './inventory.service';

class ConsumptionDto {
  @IsString() @Length(1, 30) test_code: string;
  @IsInt() @Min(1) qty: number;
}

class ItemDto implements ItemInput {
  @IsString() @Length(2, 30) code: string;
  @IsString() @Length(1, 120) name: string;
  @IsIn(['reagent', 'consumable', 'equipment']) kind: 'reagent' | 'consumable' | 'equipment';
  @IsString() @Length(1, 20) unit: string;
  @IsInt() @Min(1) pack_size: number;
  @IsOptional() @IsInt() @Min(0) default_min?: number;
  @IsOptional() @IsInt() @Min(0) default_reorder?: number;
  @IsOptional() @IsObject() levels?: Record<string, { min: number; reorder: number }>;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ConsumptionDto) consumption?: ConsumptionDto[];
  @IsOptional() @IsIn(['active', 'inactive']) status?: 'active' | 'inactive';
}

class MovementDto {
  @IsIn(MANUAL_MOVEMENTS) type: ManualMovement;
  @IsInt() qty: number;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
  @IsOptional() @IsString() @MaxLength(40) transfer_no?: string;
}

class AddStockDto {
  @IsUUID() item_id: string;
  @IsString() @Length(1, 40) lot_no: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) expiry_date?: string;
  @IsOptional() @IsString() @MaxLength(60) location?: string;
  @IsInt() @Min(1) qty: number;
  @IsIn(['opening', 'transfer_in']) source: 'opening' | 'transfer_in';
  @IsOptional() @IsString() @MaxLength(40) transfer_no?: string;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

class PoLineDto {
  @IsUUID() item_id: string;
  @IsInt() @Min(1) packs: number;
  @IsOptional() @IsInt() @Min(0) unit_cost_minor?: number;
}

class PurchaseRequestDto {
  @IsOptional() @IsString() @MaxLength(120) supplier?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => PoLineDto) lines: PoLineDto[];
}

class PlaceOrderDto {
  @IsString() @Length(2, 120) supplier: string;
}

class ReceiptLineDto {
  @IsUUID() line_id: string;
  @IsInt() @Min(1) packs: number;
  @IsString() @Length(1, 40) lot_no: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) expiry_date?: string;
  @IsOptional() @IsString() @MaxLength(60) location?: string;
}

class ReceiptDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => ReceiptLineDto) lines: ReceiptLineDto[];
}

class ReasonDto {
  @IsString() @Length(3, 500) reason: string;
}

/** Spec module 13. Items are kept in the cloud; stock and purchases on the branch server. */
@Controller('inventory')
export class InventoryController {
  constructor(
    private readonly inventory: InventoryService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('items')
  @RequirePermission('inventory:read')
  items(@Auth() a: AuthContext) {
    return this.inventory.listItems(a.tenantId);
  }

  @Post('items')
  @OnlyIn('cloud')
  @RequirePermission('inventory:manage')
  createItem(@Auth() a: AuthContext, @Body() dto: ItemDto) {
    return this.inventory.saveItem(a.tenantId, a.userId, null, dto);
  }

  @Patch('items/:id')
  @OnlyIn('cloud')
  @RequirePermission('inventory:manage')
  updateItem(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Headers('if-match') ifMatch: string | undefined, @Body() dto: ItemDto) {
    return this.inventory.saveItem(a.tenantId, a.userId, id, dto, requireIfMatch(ifMatch));
  }

  /** On a branch server, its own branch; in the cloud, pass branch_id. */
  @Get('stock')
  @RequirePermission('inventory:read')
  stock(@Auth() a: AuthContext, @Query('branch_id') branchId?: string) {
    return this.inventory.stock(a.tenantId, this.branchFor(a, 'inventory:read', branchId));
  }

  @Get('alerts')
  @RequirePermission('inventory:read')
  alerts(@Auth() a: AuthContext, @Query('branch_id') branchId?: string) {
    return this.inventory.alerts(a.tenantId, this.branchFor(a, 'inventory:read', branchId));
  }

  @Get('lots/:id/movements')
  @RequirePermission('inventory:read')
  movements(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.inventory.movements(a.tenantId, id).then((r) => {
      if (!a.allows('inventory:read', r.lot.branch_id)) throw new ForbiddenException({ code: 'permission_denied', message: 'Missing permission inventory:read for this branch' });
      return r;
    });
  }

  @Post('lots/:id/movements')
  @OnlyIn('node')
  @RequirePermission('inventory:manage')
  move(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MovementDto) {
    return this.inventory.move(a.tenantId, this.nodeBranch(), a.userId, id, dto);
  }

  @Post('stock')
  @OnlyIn('node')
  @RequirePermission('inventory:manage')
  addStock(@Auth() a: AuthContext, @Body() dto: AddStockDto) {
    return this.inventory.addStock(a.tenantId, this.nodeBranch(), a.userId, dto);
  }

  @Get('purchase-orders')
  @RequirePermission('inventory:read')
  purchases(@Auth() a: AuthContext, @Query('status') status?: string) {
    const scope = a.scopeOf('inventory:read');
    return this.inventory.purchases(a.tenantId, scope === 'all' ? 'all' : [...scope], status || undefined);
  }

  @Get('purchase-orders/:id')
  @RequirePermission('inventory:read')
  async purchase(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    const po = await this.inventory.purchase(a.tenantId, id);
    if (!a.allows('inventory:read', po.branch_id)) throw new ForbiddenException({ code: 'permission_denied', message: 'Missing permission inventory:read for this branch' });
    return po;
  }

  /** Anyone who can see stock may ask for more; ordering and receiving need inventory:manage. */
  @Post('purchase-orders')
  @OnlyIn('node')
  @RequirePermission('inventory:read')
  request(@Auth() a: AuthContext, @Body() dto: PurchaseRequestDto) {
    return this.inventory.requestPurchase(a.tenantId, this.nodeBranch(), a.userId, dto);
  }

  @Post('purchase-orders/:id/order')
  @OnlyIn('node')
  @RequirePermission('inventory:manage')
  order(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PlaceOrderDto) {
    return this.inventory.placeOrder(a.tenantId, this.nodeBranch(), a.userId, id, dto.supplier);
  }

  @Post('purchase-orders/:id/receipts')
  @OnlyIn('node')
  @RequirePermission('inventory:manage')
  receive(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReceiptDto) {
    return this.inventory.receive(a.tenantId, this.nodeBranch(), a.userId, id, dto.lines);
  }

  @Post('purchase-orders/:id/cancel')
  @OnlyIn('node')
  @RequirePermission('inventory:manage')
  cancel(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.inventory.cancelPurchase(a.tenantId, this.nodeBranch(), a.userId, id, dto.reason);
  }

  private nodeBranch(): string {
    return this.config.nodeIdentity!.branch_id;
  }

  private branchFor(a: AuthContext, permission: string, requested?: string): string {
    const branch = this.config.deploymentMode === 'node' ? this.nodeBranch() : requested;
    if (!branch) throw new ForbiddenException({ code: 'branch_required', message: 'Pass branch_id' });
    if (!a.allows(permission, branch)) throw new ForbiddenException({ code: 'permission_denied', message: `Missing permission ${permission} for this branch` });
    return branch;
  }
}
