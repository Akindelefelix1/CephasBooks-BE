import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AccountingService } from './accounting.service.ts';

const DAY = 24 * 60 * 60 * 1000;

@Injectable()
export class AssetDepreciationSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AssetDepreciationSchedulerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly accounting: AccountingService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.runSafely(), DAY);
    this.timer.unref?.();
    setTimeout(() => void this.runSafely(), 15_000).unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async runSafely() {
    if (this.running) return;
    this.running = true;
    try {
      const count = await this.accounting.runScheduledAssetDepreciation();
      if (count > 0) this.logger.log(`Automatically posted ${count} depreciation period(s)`);
    } catch (error) {
      this.logger.error(
        'Automatic depreciation cycle failed',
        error instanceof Error ? error.stack : String(error),
      );
    } finally {
      this.running = false;
    }
  }
}
