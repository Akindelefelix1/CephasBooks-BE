import { Module } from '@nestjs/common';
import { RolesGuard } from '../../common/guards/roles.guard.ts';
import { AccountingController } from './accounting.controller.ts';
import { AccountingService } from './accounting.service.ts';
import { AssetDepreciationSchedulerService } from './asset-depreciation-scheduler.service.ts';
@Module({ controllers: [AccountingController], providers: [AccountingService, AssetDepreciationSchedulerService, RolesGuard] })
export class AccountingModule {}
