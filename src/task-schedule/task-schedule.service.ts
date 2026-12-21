import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import * as os from 'node:os';
import * as process from 'node:process';
// eslint-disable-next-line max-len
import { ExecutionCoordinatorService } from '../execution-coordinator/execution-coordinator.service';
import { WorkerService } from '../worker/worker.service';
import { ExecutionAttemptService } from '../execution/execution-attempt.service';
import { ExecutionWorkSignal } from '../execution/execution-work-signal';

const FINALIZATION_STALE_AFTER_MS = 5 * 60 * 1000;

@Injectable()
export class TaskScheduleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaskScheduleService.name);
  private unsubscribe?: () => void;
  private pending = false;
  private stopping = false;
  private processing: Promise<void> | null = null;

  constructor(
    private readonly executionCoordinatorService: ExecutionCoordinatorService,
    private readonly workerService: WorkerService,
    private readonly executionAttemptService: ExecutionAttemptService,
    private readonly workSignal: ExecutionWorkSignal,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.workSignal.subscribe(() => {
      void this.requestProcessing().catch((error) => {
        this.logger.error('Failed to process pending execution work', error);
      });
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.unsubscribe?.();
    await this.processing?.catch(() => undefined);
  }

  private getCPUAndMemoryUsage() {
    const cpuCount = os.cpus().length;
    const loadAvg = os.loadavg()[0];
    const cpuUsagePercent = (loadAvg / cpuCount) * 100;
    const totalMemory = os.totalmem();
    const availableMemory = Math.min(
      totalMemory,
      Math.max(0, process.availableMemory()),
    );
    const usedMemory = totalMemory - availableMemory;
    const memoryUsagePercent = (usedMemory / totalMemory) * 100;

    const processMemoryUsage = process.memoryUsage();
    const heapUsed =
      Math.round((processMemoryUsage.heapUsed / 1024 / 1024) * 100) / 100; // MB

    return {
      cpuUsagePercent,
      memoryUsagePercent,
      heapUsed,
    };
  }

  @Cron(CronExpression.EVERY_5_SECONDS, {
    waitForCompletion: true,
  })
  async handleCron(): Promise<void> {
    await this.requestProcessing();
  }

  private requestProcessing(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.pending = true;
    if (!this.processing) {
      // A coordinator pass can process work from several independent requests.
      this.processing = context.with(ROOT_CONTEXT, () => this.processPending());
    }
    return this.processing;
  }

  private async processPending(): Promise<void> {
    try {
      while (this.pending && !this.stopping) {
        this.pending = false;
        if (await this.processWork()) this.pending = true;
      }
    } finally {
      this.processing = null;
    }
  }

  private async processWork(): Promise<boolean> {
    const processed = [
      await this.executionCoordinatorService.prepareAgentWork(),
      await this.executionCoordinatorService.acceptResults(),
      await this.executionCoordinatorService.finalizeReady(),
      await this.executionCoordinatorService.publishNotifications(),
    ];
    const { cpuUsagePercent, memoryUsagePercent } = this.getCPUAndMemoryUsage();

    if (cpuUsagePercent > 80 || memoryUsagePercent > 80) {
      this.logger.warn(
        `Skipping new tool execution: ${cpuUsagePercent.toFixed(2)}% CPU, ` +
          `${memoryUsagePercent.toFixed(2)}% memory.`,
      );
      return processed.some((count) => count > 0);
    }

    processed.push(
      await this.executionCoordinatorService.executeReadyTools(),
      await this.executionCoordinatorService.acceptResults(),
      await this.executionCoordinatorService.finalizeReady(),
      await this.executionCoordinatorService.publishNotifications(),
    );
    return processed.some((count) => count > 0);
  }

  @Cron(CronExpression.EVERY_30_SECONDS, {
    waitForCompletion: true,
  })
  async handleStaleRecovery() {
    try {
      const recoveredEffects =
        await this.executionCoordinatorService.recoverStaleToolEffects();
      if (recoveredEffects > 0) {
        this.logger.log(
          `Recovered ${recoveredEffects} stale local tool effect(s)`,
        );
      }
      const expired = await this.executionAttemptService.expireStaleAttempts();
      if (expired > 0) {
        this.logger.log(`Expired ${expired} stale step attempt(s)`);
      }
      const expiredConfirmations =
        await this.executionCoordinatorService.expireConfirmations();
      if (expiredConfirmations > 0) {
        this.logger.log(
          `Expired ${expiredConfirmations} pending confirmation(s)`,
        );
      }
      const recovered =
        await this.executionCoordinatorService.recoverStaleFinalizations(
          FINALIZATION_STALE_AFTER_MS,
        );
      if (recovered > 0) {
        this.logger.log(`Recovered ${recovered} stale finalization(s)`);
      }
      const offlined = await this.workerService.markStaleOffline(60);
      if (offlined > 0) {
        this.logger.log(`Marked ${offlined} worker(s) as offline`);
      }
    } catch (error) {
      this.logger.error(`Error during stale recovery: ${error.message}`);
    }
  }
}
