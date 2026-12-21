import { ExecutionWorkSignal } from '../../../src/execution/execution-work-signal';
import os from 'node:os';
import { TaskScheduleService } from '../../../src/task-schedule/task-schedule.service';

describe('TaskScheduleService', () => {
  function buildService() {
    const coordinator = {
      prepareAgentWork: jest.fn().mockResolvedValue(0),
      acceptResults: jest.fn().mockResolvedValue(0),
      publishNotifications: jest.fn().mockResolvedValue(0),
      finalizeReady: jest.fn().mockResolvedValue(0),
      executeReadyTools: jest.fn().mockResolvedValue(0),
      recoverStaleToolEffects: jest.fn().mockResolvedValue(0),
      expireConfirmations: jest.fn().mockResolvedValue(0),
      recoverStaleFinalizations: jest.fn().mockResolvedValue(0),
    };
    const workers = {
      markStaleOffline: jest.fn().mockResolvedValue(0),
    };
    const attempts = {
      expireStaleAttempts: jest.fn().mockResolvedValue(0),
    };
    const signal = new ExecutionWorkSignal();
    const service = new TaskScheduleService(
      coordinator as any,
      workers as any,
      attempts as any,
      signal,
    );
    return { service, coordinator, workers, attempts, signal };
  }

  it('finalizes accepted results even under resource pressure', async () => {
    const { service, coordinator } = buildService();
    jest.spyOn(service as any, 'getCPUAndMemoryUsage').mockReturnValue({
      cpuUsagePercent: 10,
      memoryUsagePercent: 90,
      heapUsed: 100,
    });

    await service.handleCron();

    expect(coordinator.finalizeReady).toHaveBeenCalledTimes(1);
    expect(coordinator.publishNotifications).toHaveBeenCalledTimes(1);
    expect(coordinator.executeReadyTools).not.toHaveBeenCalled();
    expect(coordinator.finalizeReady.mock.invocationCallOrder[0]).toBeLessThan(
      coordinator.publishNotifications.mock.invocationCallOrder[0],
    );
  });

  it('processes arrivals immediately and coalesces arrivals while work is running', async () => {
    const { service, coordinator, signal } = buildService();
    jest.spyOn(service as any, 'getCPUAndMemoryUsage').mockReturnValue({
      cpuUsagePercent: 10,
      memoryUsagePercent: 90,
      heapUsed: 100,
    });
    let release!: () => void;
    const first = new Promise<number>((resolve) => {
      release = () => resolve(0);
    });
    coordinator.prepareAgentWork.mockReturnValueOnce(first);
    service.onModuleInit();
    signal.notify();
    expect(coordinator.prepareAgentWork).toHaveBeenCalledTimes(1);
    signal.notify();
    signal.notify();
    const periodic = service.handleCron();
    expect(coordinator.prepareAgentWork).toHaveBeenCalledTimes(1);
    release();
    await periodic;
    expect(coordinator.prepareAgentWork).toHaveBeenCalledTimes(2);
    expect(coordinator.acceptResults).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
    signal.notify();
    expect(coordinator.prepareAgentWork).toHaveBeenCalledTimes(2);
  });

  it('processes the new work produced by an accepted result immediately', async () => {
    const { service, coordinator } = buildService();
    jest.spyOn(service as any, 'getCPUAndMemoryUsage').mockReturnValue({
      cpuUsagePercent: 10,
      memoryUsagePercent: 90,
      heapUsed: 100,
    });
    coordinator.acceptResults.mockResolvedValueOnce(1);
    await service.handleCron();
    expect(coordinator.acceptResults).toHaveBeenCalledTimes(2);
  });

  it('uses memory available to the process instead of raw free memory', () => {
    const { service } = buildService();
    const availableMemory = jest
      .spyOn(process, 'availableMemory')
      .mockReturnValue(300);
    const totalMemory = jest.spyOn(os, 'totalmem').mockReturnValue(1000);

    const usage = (service as any).getCPUAndMemoryUsage();

    expect(usage.memoryUsagePercent).toBe(70);
    availableMemory.mockRestore();
    totalMemory.mockRestore();
  });

  it('reconciles local effects before generic lease expiry', async () => {
    const coordinator = {
      recoverStaleToolEffects: jest.fn().mockResolvedValue(1),
      expireConfirmations: jest.fn().mockResolvedValue(0),
      recoverStaleFinalizations: jest.fn().mockResolvedValue(0),
    };
    const workers = {
      markStaleOffline: jest.fn().mockResolvedValue(0),
    };
    const attempts = {
      expireStaleAttempts: jest.fn().mockResolvedValue(1),
    };
    const service = new TaskScheduleService(
      coordinator as any,
      workers as any,
      attempts as any,
      new ExecutionWorkSignal(),
    );

    await service.handleStaleRecovery();

    expect(coordinator.recoverStaleToolEffects).toHaveBeenCalledTimes(1);
    expect(attempts.expireStaleAttempts).toHaveBeenCalledTimes(1);
    expect(
      coordinator.recoverStaleToolEffects.mock.invocationCallOrder[0],
    ).toBeLessThan(attempts.expireStaleAttempts.mock.invocationCallOrder[0]);
  });
});
