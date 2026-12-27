import { ExecutionWorkSignal } from '../../../src/execution/execution-work-signal';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'crypto';
import { ExecutionAttemptService } from '../../../src/execution/execution-attempt.service';
import { ExecutionResultReceiptEntity } from '../../../src/execution/execution-result-receipt.entity';
import { ExecutionStepAttemptStatus } from '../../../src/execution/execution-step-attempt-status.enum';
import { ExecutionStepAttemptEntity } from '../../../src/execution/execution-step-attempt.entity';
import { ExecutionStepDependencyEntity } from '../../../src/execution/execution-step-dependency.entity';
import { ExecutionStepKind } from '../../../src/execution/execution-step-kind.enum';
import { ExecutionStepStatus } from '../../../src/execution/execution-step-status.enum';
import { ExecutionStepEntity } from '../../../src/execution/execution-step.entity';
import { ExecutionEntity } from '../../../src/execution/execution.entity';
import { ExecutionStatus } from '../../../src/execution/execution-status.enum';
import { ExecutionOperationEntity } from '../../../src/execution/execution-operation.entity';
import { ExecutionOperationRecoveryClass } from '../../../src/execution/execution-operation-recovery-class.enum';
import { ExecutionOperationStatus } from '../../../src/execution/execution-operation-status.enum';
import { ExecutionToolPlanEntity } from '../../../src/execution/execution-tool-plan.entity';
import { ExecutionEventEntity } from '../../../src/execution/execution-event.entity';
import { ExecutionOperationKind } from '../../../src/execution/execution-operation-kind.enum';
import { ExecutionArtifactEntity } from '../../../src/execution/execution-artifact.entity';
import { WorkerEntity } from '../../../src/worker/worker.entity';
import { WorkerKind } from '../../../src/worker/worker-kind.enum';
import { ExecutionEffectJournalEntity } from '../../../src/execution/execution-effect-journal.entity';
import { LOCAL_TOOL_RUNTIME_WORKER_ID } from '../../../src/execution/execution-tool.constants';
import { AGENT_LOOP_TASK_TYPES } from '../../../src/execution/execution.constants';

const EXECUTION_ID = '018f1d8a-54d7-7d63-a1ee-5e9a6adca701';
const STEP_ID = '018f1d8a-54d7-7d63-a1ee-5e9a6adca702';
const OPERATION_ID = '018f1d8a-54d7-7d63-a1ee-5e9a6adca703';
const ATTEMPT_ID = '018f1d8a-54d7-7d63-a1ee-5e9a6adca704';
const WORKER_ID = '018f1d8a-54d7-7d63-a1ee-5e9a6adca705';
const TOOL_CALL_ID = '018f1d8a-54d7-7d63-a1ee-5e9a6adca706';
const ARTIFACT_ID = '018f1d8a-54d7-7d63-a1ee-5e9a6adca709';

describe('ExecutionAttemptService', () => {
  let service: ExecutionAttemptService;
  let signal: ExecutionWorkSignal;
  let transactionCommitted: boolean;
  let stepRepo: Record<string, jest.Mock>;
  let attemptRepo: Record<string, jest.Mock>;
  let receiptRepo: Record<string, jest.Mock>;
  let dependencyRepo: Record<string, jest.Mock>;
  let executionRepo: Record<string, jest.Mock>;
  let operationRepo: Record<string, jest.Mock>;
  let toolPlanRepo: Record<string, jest.Mock>;
  let eventRepo: Record<string, jest.Mock>;
  let artifactRepo: Record<string, jest.Mock>;
  let workerRepo: Record<string, jest.Mock>;
  let effectJournalRepo: Record<string, jest.Mock>;
  let artifactStorage: Record<string, jest.Mock>;
  let manager: Record<string, jest.Mock>;

  const readyStep = () => ({
    stepId: STEP_ID,
    executionId: EXECUTION_ID,
    operationId: OPERATION_ID,
    status: ExecutionStepStatus.READY,
    version: 1,
    currentAttemptId: null,
    stepKind: ExecutionStepKind.SERVICE,
    outputArtifactRefs: [],
    work: { taskType: 'detect-language' },
    resourceKeys: [],
    availableAt: new Date(Date.now() - 1_000),
    deadline: new Date(Date.now() + 60_000),
  });

  const runningAttempt = () => ({
    attemptId: ATTEMPT_ID,
    executionId: EXECUTION_ID,
    stepId: STEP_ID,
    operationId: OPERATION_ID,
    claimedBy: WORKER_ID,
    status: ExecutionStepAttemptStatus.RUNNING,
    leaseExpiresAt: new Date(Date.now() + 60_000),
    resultReceiptId: null,
  });

  const dispatchedOperation = () => ({
    operationId: OPERATION_ID,
    executionId: EXECUTION_ID,
    stepId: STEP_ID,
    status: ExecutionOperationStatus.DISPATCHED,
    recoveryClass: ExecutionOperationRecoveryClass.READ_ONLY_REPLAYABLE,
    currentAttemptId: ATTEMPT_ID,
    operationKind: ExecutionOperationKind.ARTIFACT_PROCESSING,
    causedByEventId: '018f1d8a-54d7-7d63-a1ee-5e9a6adca707',
    error: null,
    finishedAt: null,
  });

  beforeEach(() => {
    stepRepo = {
      findOne: jest.fn(),
      findOneBy: jest.fn(),
      save: jest.fn(async (value) => value),
    };
    attemptRepo = {
      findOne: jest.fn(),
      findOneBy: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => value),
    };
    receiptRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => value),
    };
    dependencyRepo = {
      findBy: jest.fn().mockResolvedValue([]),
    };
    executionRepo = {
      findOne: jest.fn().mockResolvedValue({
        executionId: EXECUTION_ID,
        rootExecutionId: EXECUTION_ID,
        turnId: null,
        lastSequence: '1',
        lastEventId: '018f1d8a-54d7-7d63-a1ee-5e9a6adca707',
        status: ExecutionStatus.QUEUED,
      }),
      findOneBy: jest.fn(),
      save: jest.fn(async (value) => value),
    };
    operationRepo = {
      findOne: jest.fn().mockResolvedValue({
        ...dispatchedOperation(),
        status: ExecutionOperationStatus.PREPARED,
        currentAttemptId: null,
      }),
      findOneBy: jest.fn().mockImplementation(async ({ operationId }) => ({
        operationId,
        status: ExecutionOperationStatus.PLANNED,
      })),
      save: jest.fn(async (value) => value),
    };
    toolPlanRepo = {
      findOneBy: jest.fn().mockResolvedValue({
        operationId: OPERATION_ID,
        stepId: STEP_ID,
        toolCallId: TOOL_CALL_ID,
      }),
    };
    eventRepo = {
      find: jest.fn().mockResolvedValue([
        {
          eventId: '018f1d8a-54d7-7d63-a1ee-5e9a6adca708',
          rootExecutionId: EXECUTION_ID,
          sequence: '1',
          producerComponent: 'documents-backend',
          producerSequence: '1',
          eventType: 'operation.started',
          operationId: OPERATION_ID,
          attemptId: ATTEMPT_ID,
          envelope: {
            sequence: 1,
            eventType: 'operation.started',
            operationId: OPERATION_ID,
            attemptId: ATTEMPT_ID,
            payload: {
              operationKind: 'artifact_processing',
              status: 'dispatched',
              name: 'detect-language',
            },
          },
        },
      ]),
      create: jest.fn((value) => value),
    };
    artifactRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      findBy: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(),
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => value),
    };
    artifactStorage = {
      save: jest.fn(async (_manager, input) =>
        artifactRepo.save(
          artifactRepo.create({
            ...input,
            storageRef: `postgres:v1:${input.artifactId}`,
          }),
        ),
      ),
      hydrate: jest.fn(async (artifact) => artifact),
    };
    workerRepo = {
      findOne: jest.fn(),
    };
    effectJournalRepo = {
      findOne: jest.fn(),
      findOneBy: jest.fn(),
    };
    manager = {
      getRepository: jest.fn((entity) => {
        if (entity === ExecutionStepEntity) return stepRepo;
        if (entity === ExecutionStepAttemptEntity) return attemptRepo;
        if (entity === ExecutionResultReceiptEntity) return receiptRepo;
        if (entity === ExecutionStepDependencyEntity) return dependencyRepo;
        if (entity === ExecutionEntity) return executionRepo;
        if (entity === ExecutionOperationEntity) return operationRepo;
        if (entity === ExecutionToolPlanEntity) return toolPlanRepo;
        if (entity === ExecutionEventEntity) return eventRepo;
        if (entity === ExecutionArtifactEntity) return artifactRepo;
        if (entity === WorkerEntity) return workerRepo;
        if (entity === ExecutionEffectJournalEntity) return effectJournalRepo;
        throw new Error(`Unexpected repository ${entity.name}`);
      }),
      query: jest.fn().mockResolvedValue([]),
      save: jest.fn(async (value) => value),
    };
    signal = new ExecutionWorkSignal();
    transactionCommitted = false;
    service = new ExecutionAttemptService(
      {
        transaction: jest.fn(async (callback) => {
          transactionCommitted = false;
          const result = await callback(manager);
          transactionCommitted = true;
          return result;
        }),
        getRepository: manager.getRepository,
        query: manager.query,
      } as any,
      undefined as any,
      artifactStorage as any,
      signal,
    );
  });

  it('reports cancellation without extending the lease before an effect', async () => {
    const attempt = runningAttempt();
    const originalExpiry = attempt.leaseExpiresAt;
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: new Date(),
    });

    const control = await service.renewAttemptLease(
      ATTEMPT_ID,
      WORKER_ID,
      60_000,
    );

    expect(control).toEqual({
      leaseExpiresAt: originalExpiry,
      leaseRemainingMs: expect.any(Number),
      cancelled: true,
    });
    expect(control.leaseRemainingMs).toBeGreaterThan(0);
    expect(attemptRepo.save).not.toHaveBeenCalled();
  });

  it('reports the server-side lease window capped by the step deadline', async () => {
    const attempt = runningAttempt();
    const deadline = new Date(Date.now() + 10_000);
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
      deadline,
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: null,
    });

    const control = await service.renewAttemptLease(
      ATTEMPT_ID,
      WORKER_ID,
      60_000,
    );

    expect(control.cancelled).toBe(false);
    expect(control.leaseExpiresAt).toEqual(deadline);
    expect(control.leaseRemainingMs).toBeGreaterThan(0);
    expect(control.leaseRemainingMs).toBeLessThanOrEqual(10_000);
    expect(attemptRepo.save).toHaveBeenCalledWith(attempt);
  });

  it('exposes cancellation to a federated reader before artifact creation', async () => {
    attemptRepo.findOneBy.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: new Date(),
    });

    const control = await service.readAttemptControl(ATTEMPT_ID, WORKER_ID);

    expect(control.cancelled).toBe(true);
    expect(control.leaseExpiresAt).toEqual(expect.any(Date));
  });

  it('revokes input artifact access after cancellation was requested', async () => {
    attemptRepo.findOneBy.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
      inputArtifactRefs: [{ role: 'source', artifactId: ARTIFACT_ID }],
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: new Date(),
    });

    await expect(
      service.getInputArtifact(ATTEMPT_ID, WORKER_ID, ARTIFACT_ID),
    ).rejects.toThrow('artifact_not_authorized');
  });

  it('resolves an externally stored input artifact through the storage abstraction', async () => {
    attemptRepo.findOneBy.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
      inputArtifactRefs: [{ role: 'source', artifactId: ARTIFACT_ID }],
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      rootExecutionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: null,
    });
    const artifact = {
      artifactId: ARTIFACT_ID,
      rootExecutionId: EXECUTION_ID,
      storageRef: `file:v1/aa/bb/${ARTIFACT_ID}.blob`,
      body: null,
    };
    const builder = {
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(artifact),
    };
    artifactRepo.createQueryBuilder.mockReturnValue(builder);
    artifactStorage.hydrate.mockImplementation(async (value) => {
      value.body = Buffer.from('external input');
      return value;
    });

    await expect(
      service.getInputArtifact(ATTEMPT_ID, WORKER_ID, ARTIFACT_ID),
    ).resolves.toMatchObject({ body: Buffer.from('external input') });
    expect(artifactStorage.hydrate).toHaveBeenCalledWith(artifact);
  });

  it('stores an output artifact under the active fenced attempt', async () => {
    const body = Buffer.from('{"points":[]}');
    attemptRepo.findOne.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      currentAttemptId: ATTEMPT_ID,
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      rootExecutionId: EXECUTION_ID,
    });

    const ack = await service.uploadOutputArtifact(ATTEMPT_ID, WORKER_ID, {
      artifactId: ARTIFACT_ID,
      kind: 'vector_points',
      contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
      size: body.length,
      mediaType: 'application/json',
      bodyBase64: body.toString('base64'),
      dataClassification: 'workspace',
    });

    expect(ack.code).toBe('received');
    expect(artifactStorage.save).toHaveBeenCalledWith(
      manager,
      expect.objectContaining({
        artifactId: ARTIFACT_ID,
        producedByAttemptId: ATTEMPT_ID,
        body,
      }),
    );
    expect(artifactRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        artifactId: ARTIFACT_ID,
        producedByAttemptId: ATTEMPT_ID,
        body,
      }),
    );
  });

  it('stores an authorized exchange as sensitive regardless of worker labels', async () => {
    attemptRepo.findOne.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      stepKind: ExecutionStepKind.INFERENCE,
      currentAttemptId: ATTEMPT_ID,
      work: {
        taskType: 'summarize-map',
        inferenceCapture: {
          schemaVersion: 'inference-capture/1',
          purpose: 'evaluation',
          authorizedBy: '7',
        },
      },
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      rootExecutionId: EXECUTION_ID,
      taskType: 'summarize',
      ownerPrincipal: '7',
      payload: {},
    });
    const body = Buffer.from(
      JSON.stringify({
        schemaVersion: 'inference-exchange/1',
        executionId: EXECUTION_ID,
        stepId: STEP_ID,
        operationId: OPERATION_ID,
        attemptId: ATTEMPT_ID,
        callIndex: 1,
        status: 'completed',
        request: {
          method: 'POST',
          path: '/v1/chat/completions',
          bodyBase64: 'e30=',
        },
        response: { status: 200, bodyBase64: 'e30=' },
      }),
    );
    const ack = await service.uploadOutputArtifact(ATTEMPT_ID, WORKER_ID, {
      artifactId: ARTIFACT_ID,
      kind: 'inference_exchange',
      contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
      size: body.length,
      mediaType: 'application/json',
      bodyBase64: body.toString('base64'),
      dataClassification: 'public',
    });
    expect(ack.code).toBe('received');
    expect(artifactStorage.save).toHaveBeenCalledWith(
      manager,
      expect.objectContaining({
        body,
        dataClassification: 'sensitive',
        retentionClass: 'operational',
        producedByAttemptId: ATTEMPT_ID,
        expiresAt: expect.any(Date),
      }),
    );
  });

  it.each([true, false])(
    'enforces the capture grant and sensitive classification for template runtime: %s',
    async (authorized) => {
      attemptRepo.findOne.mockResolvedValue(runningAttempt());
      stepRepo.findOneBy.mockResolvedValue({
        ...readyStep(),
        stepKind: ExecutionStepKind.INFERENCE,
        currentAttemptId: ATTEMPT_ID,
        work: authorized
          ? {
              inferenceCapture: {
                schemaVersion: 'inference-capture/1',
                purpose: 'evaluation',
                authorizedBy: '7',
              },
            }
          : {},
      });
      executionRepo.findOneBy.mockResolvedValue({
        executionId: EXECUTION_ID,
        rootExecutionId: EXECUTION_ID,
        ownerPrincipal: '7',
      });
      const template = 'PRIVATE_TEMPLATE_Ω';
      const hash =
        'sha256:' +
        createHash('sha256').update(JSON.stringify(template)).digest('hex');
      const body = Buffer.from(
        JSON.stringify({
          schemaVersion: 'inference-runtime/1',
          executionId: EXECUTION_ID,
          stepId: STEP_ID,
          operationId: OPERATION_ID,
          attemptId: ATTEMPT_ID,
          complete: true,
          calls: [
            {
              callIndex: 1,
              engine: { properties: { chatTemplateHash: hash } },
            },
          ],
          templates: { [hash]: template },
        }),
      );
      const pending = service.uploadOutputArtifact(ATTEMPT_ID, WORKER_ID, {
        artifactId: ARTIFACT_ID,
        kind: 'inference_runtime',
        mediaType: 'application/json',
        dataClassification: 'public',
        contentHash:
          'sha256:' + createHash('sha256').update(body).digest('hex'),
        size: body.length,
        bodyBase64: body.toString('base64'),
      });
      if (!authorized) {
        await expect(pending).rejects.toThrow('invalid_inference_runtime');
        expect(artifactStorage.save).not.toHaveBeenCalled();
      } else {
        expect((await pending).code).toBe('received');
        expect(artifactStorage.save).toHaveBeenCalledWith(
          manager,
          expect.objectContaining({ dataClassification: 'sensitive', body }),
        );
      }
    },
  );

  it('rejects an exchange when the execution never authorized capture', async () => {
    attemptRepo.findOne.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      currentAttemptId: ATTEMPT_ID,
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      rootExecutionId: EXECUTION_ID,
      taskType: 'summarize',
      payload: {},
      ownerPrincipal: '7',
    });
    const body = Buffer.from('{}');
    await expect(
      service.uploadOutputArtifact(ATTEMPT_ID, WORKER_ID, {
        artifactId: ARTIFACT_ID,
        kind: 'inference_exchange',
        contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
        size: body.length,
        mediaType: 'application/json',
        bodyBase64: body.toString('base64'),
        dataClassification: 'workspace',
      }),
    ).rejects.toThrow('invalid_inference_exchange');
    expect(artifactStorage.save).not.toHaveBeenCalled();
  });

  it('fences an output artifact after the attempt is superseded', async () => {
    const body = Buffer.from('{"points":[]}');
    attemptRepo.findOne.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      currentAttemptId: '018f1d8a-54d7-7d63-a1ee-5e9a6adca799',
    });

    const ack = await service.uploadOutputArtifact(ATTEMPT_ID, WORKER_ID, {
      artifactId: ARTIFACT_ID,
      kind: 'vector_points',
      contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
      size: body.length,
      mediaType: 'application/json',
      bodyBase64: body.toString('base64'),
      dataClassification: 'workspace',
    });

    expect(ack.code).toBe('stale_attempt');
    expect(artifactRepo.save).not.toHaveBeenCalled();
  });

  it('rejects a new output artifact after cancellation was requested', async () => {
    const body = Buffer.from('{"points":[]}');
    attemptRepo.findOne.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      rootExecutionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: new Date(),
    });

    const ack = await service.uploadOutputArtifact(ATTEMPT_ID, WORKER_ID, {
      artifactId: ARTIFACT_ID,
      kind: 'vector_points',
      contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
      size: body.length,
      mediaType: 'application/json',
      bodyBase64: body.toString('base64'),
      dataClassification: 'workspace',
    });

    expect(ack.code).toBe('stale_attempt');
    expect(artifactRepo.save).not.toHaveBeenCalled();
  });

  it('keeps the duplicate artifact acknowledgement after cancellation', async () => {
    const body = Buffer.from('{"points":[]}');
    const contentHash = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    attemptRepo.findOne.mockResolvedValue(runningAttempt());
    stepRepo.findOneBy.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    });
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      rootExecutionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: new Date(),
    });
    artifactRepo.findOneBy.mockResolvedValue({
      artifactId: ARTIFACT_ID,
      rootExecutionId: EXECUTION_ID,
      producedByAttemptId: ATTEMPT_ID,
      kind: 'vector_points',
      mediaType: 'application/json',
      contentHash,
      size: String(body.length),
    });

    const ack = await service.uploadOutputArtifact(ATTEMPT_ID, WORKER_ID, {
      artifactId: ARTIFACT_ID,
      kind: 'vector_points',
      contentHash,
      size: body.length,
      mediaType: 'application/json',
      bodyBase64: body.toString('base64'),
      dataClassification: 'workspace',
    });

    expect(ack.code).toBe('duplicate');
    expect(artifactRepo.save).not.toHaveBeenCalled();
  });

  it('accepts only result artifacts produced by the same attempt', async () => {
    const attempt = runningAttempt();
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());
    artifactRepo.findBy.mockResolvedValue([
      { artifactId: ARTIFACT_ID, producedByAttemptId: ATTEMPT_ID },
    ]);

    const ack = await service.receiveResult({
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      workerId: WORKER_ID,
      result: {
        status: 'succeeded',
        stepKind: ExecutionStepKind.SERVICE,
        output: { value: { score: 0.5 } },
        artifactRefs: [
          { role: 'vector_points', artifactId: ARTIFACT_ID, revision: 1 },
        ],
      },
    });

    expect(ack.code).toBe('received');
    expect(step.outputArtifactRefs).toEqual([
      { role: 'vector_points', artifactId: ARTIFACT_ID, revision: 1 },
    ]);
  });

  it('rejects a result artifact produced by another attempt', async () => {
    const attempt = runningAttempt();
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());
    artifactRepo.findBy.mockResolvedValue([
      {
        artifactId: ARTIFACT_ID,
        producedByAttemptId: '018f1d8a-54d7-7d63-a1ee-5e9a6adca799',
      },
    ]);

    await expect(
      service.receiveResult({
        executionId: EXECUTION_ID,
        stepId: STEP_ID,
        operationId: OPERATION_ID,
        attemptId: ATTEMPT_ID,
        workerId: WORKER_ID,
        result: {
          status: 'succeeded',
          stepKind: ExecutionStepKind.SERVICE,
          artifactRefs: [
            { role: 'vector_points', artifactId: ARTIFACT_ID, revision: 1 },
          ],
        },
      }),
    ).rejects.toThrow(BadRequestException);
    expect(stepRepo.save).not.toHaveBeenCalled();
  });

  it('grants a fenced lease and marks the step running atomically', async () => {
    const step = readyStep();
    stepRepo.findOne.mockResolvedValue(step);

    const attempt = await service.grantAttempt({
      stepId: STEP_ID,
      workerId: WORKER_ID,
      leaseDurationMs: 30_000,
    });

    expect(attempt).toEqual(
      expect.objectContaining({
        executionId: EXECUTION_ID,
        stepId: STEP_ID,
        operationId: OPERATION_ID,
        claimedBy: WORKER_ID,
        status: ExecutionStepAttemptStatus.LEASED,
      }),
    );
    expect(step.status).toBe(ExecutionStepStatus.RUNNING);
    expect(step.currentAttemptId).toBe(attempt.attemptId);
    expect(attemptRepo.save.mock.invocationCallOrder[0]).toBeLessThan(
      stepRepo.save.mock.invocationCallOrder[0],
    );
    expect(executionRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ status: ExecutionStatus.RUNNING }),
    );
    expect(operationRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ExecutionOperationStatus.DISPATCHED,
        currentAttemptId: attempt.attemptId,
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'operation.started',
        operationId: OPERATION_ID,
        attemptId: attempt.attemptId,
        envelope: expect.objectContaining({
          stepId: STEP_ID,
          operationId: OPERATION_ID,
          attemptId: attempt.attemptId,
          payload: expect.objectContaining({
            operationKind: 'artifact_processing',
            status: 'dispatched',
            name: 'detect-language',
          }),
        }),
      }),
    );
  });

  it('claims the highest compatible ready step as an assignment', async () => {
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.SERVICE,
      inputArtifactRefs: [],
      work: { taskType: 'detect-language' },
    };
    manager.query
      .mockResolvedValueOnce([{ step_id: STEP_ID }])
      .mockResolvedValueOnce([]);
    stepRepo.findOneBy.mockResolvedValue(step);

    const assignment = await service.claimReadyStep({
      workerId: WORKER_ID,
      stepKinds: [ExecutionStepKind.SERVICE],
      capabilities: ['detect-language'],
      leaseDurationMs: 30_000,
    });

    expect(assignment).toEqual(
      expect.objectContaining({
        schemaVersion: 'step-assignment/1',
        executionId: EXECUTION_ID,
        stepId: STEP_ID,
        operationId: OPERATION_ID,
        stepKind: ExecutionStepKind.SERVICE,
        work: { taskType: 'detect-language' },
      }),
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('FOR UPDATE SKIP LOCKED'),
      [
        [ExecutionStepKind.SERVICE],
        ['detect-language'],
        null,
        60,
        300,
        [...AGENT_LOOP_TASK_TYPES],
      ],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining(`"executions"."status" IN ('queued', 'running')`),
      [
        [ExecutionStepKind.SERVICE],
        ['detect-language'],
        null,
        60,
        300,
        [...AGENT_LOOP_TASK_TYPES],
      ],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('"deadline" ASC NULLS LAST'),
      [
        [ExecutionStepKind.SERVICE],
        ['detect-language'],
        null,
        60,
        300,
        [...AGENT_LOOP_TASK_TYPES],
      ],
    );
  });

  it('retries an empty claim until work becomes available', async () => {
    jest.useFakeTimers();
    const assignment = {
      schemaVersion: 'step-assignment/1' as const,
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      stepKind: ExecutionStepKind.SERVICE,
      dependsOnStepIds: [],
      inputArtifactRefs: [],
      work: { taskType: 'detect-language' },
      limits: { maxDurationMs: 30_000 },
      deadline: new Date(Date.now() + 30_000).toISOString(),
    };
    const claim = jest
      .spyOn(service, 'claimReadyStep')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(assignment);

    try {
      const pending = service.claimReadyStepWithWait(
        {
          workerId: WORKER_ID,
          stepKinds: [ExecutionStepKind.SERVICE],
          capabilities: ['detect-language'],
          leaseDurationMs: 30_000,
        },
        1_000,
      );
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(pending).resolves.toEqual(assignment);
      expect(claim).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('wakes waiting claims on commit even when the signal races the first claim', async () => {
    jest.useFakeTimers();
    try {
      const version = signal.readyVersion;
      const pending = signal.waitForReady(version, 1_000);
      signal.notifyReady();
      await pending;
      await signal.waitForReady(version, 1_000);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('performs one immediate claim when waiting is disabled', async () => {
    const claim = jest.spyOn(service, 'claimReadyStep').mockResolvedValue(null);

    await expect(
      service.claimReadyStepWithWait(
        {
          workerId: WORKER_ID,
          stepKinds: [ExecutionStepKind.SERVICE],
          capabilities: ['detect-language'],
          leaseDurationMs: 30_000,
        },
        0,
      ),
    ).resolves.toBeNull();
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('rejects an excessive claim wait before querying for work', async () => {
    const claim = jest.spyOn(service, 'claimReadyStep');

    await expect(
      service.claimReadyStepWithWait(
        {
          workerId: WORKER_ID,
          stepKinds: [ExecutionStepKind.SERVICE],
          capabilities: ['detect-language'],
          leaseDurationMs: 30_000,
        },
        30_001,
      ),
    ).rejects.toThrow('invalid_claim_wait');
    expect(claim).not.toHaveBeenCalled();
  });

  it('does not claim beyond the registered worker concurrency', async () => {
    workerRepo.findOne.mockResolvedValue({
      id: WORKER_ID,
      status: 'online',
      stepKinds: [ExecutionStepKind.SERVICE],
      capabilities: ['detect-language'],
      maximumConcurrency: 1,
    });
    attemptRepo.count.mockResolvedValue(1);

    await expect(
      service.claimReadyStep({
        workerId: WORKER_ID,
        stepKinds: [ExecutionStepKind.SERVICE],
        capabilities: ['detect-language'],
        leaseDurationMs: 30_000,
        enforceRegisteredWorkerCapacity: true,
      }),
    ).resolves.toBeNull();
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('rejects claim capabilities absent from worker registration', async () => {
    workerRepo.findOne.mockResolvedValue({
      id: WORKER_ID,
      status: 'online',
      stepKinds: [ExecutionStepKind.SERVICE],
      capabilities: ['detect-language'],
      maximumConcurrency: 1,
    });

    await expect(
      service.claimReadyStep({
        workerId: WORKER_ID,
        stepKinds: [ExecutionStepKind.SERVICE],
        capabilities: ['detect-language', 'embedding'],
        leaseDurationMs: 30_000,
        enforceRegisteredWorkerCapacity: true,
      }),
    ).rejects.toThrow('claim_capabilities_not_registered');
    expect(attemptRepo.count).not.toHaveBeenCalled();
  });

  it('does not let a registered Models worker claim tool work', async () => {
    workerRepo.findOne.mockResolvedValue({
      id: WORKER_ID,
      workerKind: WorkerKind.MODELS,
      status: 'online',
      stepKinds: [ExecutionStepKind.TOOL],
      capabilities: ['tool.browser.read_current_page/1'],
      maximumConcurrency: 1,
    });

    await expect(
      service.claimReadyStep({
        workerId: WORKER_ID,
        stepKinds: [ExecutionStepKind.TOOL],
        capabilities: ['tool.browser.read_current_page/1'],
        leaseDurationMs: 30_000,
        enforceRegisteredWorkerCapacity: true,
      }),
    ).rejects.toThrow('models_tool_steps_not_allowed');
    expect(attemptRepo.count).not.toHaveBeenCalled();
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('does not grant work for a terminal execution', async () => {
    const step = readyStep();
    stepRepo.findOne.mockResolvedValue(step);
    executionRepo.findOne.mockResolvedValue({
      executionId: EXECUTION_ID,
      status: ExecutionStatus.CANCELLED,
    });

    await expect(
      service.grantAttempt({
        stepId: STEP_ID,
        workerId: WORKER_ID,
        leaseDurationMs: 30_000,
      }),
    ).rejects.toThrow('execution_not_active');
    expect(attemptRepo.save).not.toHaveBeenCalled();
  });

  it('rejects a claim while an incompatible resource is active', async () => {
    const step = { ...readyStep(), resourceKeys: ['resource:42'] };
    stepRepo.findOne.mockResolvedValue(step);
    manager.query.mockResolvedValue([{ conflict: 1 }]);

    await expect(
      service.grantAttempt({
        stepId: STEP_ID,
        workerId: WORKER_ID,
        leaseDurationMs: 30_000,
      }),
    ).rejects.toThrow('resource_conflict');
    expect(attemptRepo.save).not.toHaveBeenCalled();
  });

  it('discovers only expired local workspace effects for reconciliation', async () => {
    const leaseGrantedAt = new Date('2026-08-27T10:00:00.000Z');
    const leaseExpiresAt = new Date('2026-08-27T10:00:30.000Z');
    const attempt = {
      ...runningAttempt(),
      claimedBy: LOCAL_TOOL_RUNTIME_WORKER_ID,
      leaseGrantedAt,
      leaseExpiresAt,
    };
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
      inputArtifactRefs: [],
      work: {
        taskType: 'workspace_files.write',
        toolPlan: { operationId: OPERATION_ID },
      },
      deadline: null,
    };
    manager.query.mockResolvedValue([{ attempt_id: ATTEMPT_ID }]);
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    stepRepo.findOneBy.mockResolvedValue(step);
    executionRepo.findOneBy.mockResolvedValue({
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: new Date('2026-08-27T10:00:20.000Z'),
    });

    await expect(
      service.findRecoverableLocalEffects(
        5,
        new Date('2026-08-27T10:01:00.000Z'),
      ),
    ).resolves.toEqual([
      expect.objectContaining({
        assignment: expect.objectContaining({
          attemptId: ATTEMPT_ID,
          work: step.work,
          limits: { maxDurationMs: 30_000 },
        }),
        cancellationRequested: true,
      }),
    ]);
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining(`operation."recovery_class" = 'effect_checked'`),
      [
        LOCAL_TOOL_RUNTIME_WORKER_ID,
        new Date('2026-08-27T10:01:00.000Z'),
        ['workspace_files.write', 'workspace_files.delete'],
        5,
      ],
    );
  });

  it('requeues an expired workspace effect only after durable not-applied proof', async () => {
    const leaseExpiresAt = new Date('2026-08-27T10:00:30.000Z');
    const now = new Date('2026-08-27T10:01:00.000Z');
    const attempt = {
      ...runningAttempt(),
      claimedBy: LOCAL_TOOL_RUNTIME_WORKER_ID,
      leaseExpiresAt,
    };
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
      work: { taskType: 'workspace_files.write' },
    };
    const operation = {
      ...dispatchedOperation(),
      operationKind: ExecutionOperationKind.TOOL_CALL,
      recoveryClass: ExecutionOperationRecoveryClass.EFFECT_CHECKED,
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(operation);
    executionRepo.findOne.mockResolvedValue({
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      cancellationRequestedAt: null,
    });
    effectJournalRepo.findOne.mockResolvedValue({
      status: 'prepared',
      lastObservation: { effectStatus: 'not_applied' },
      lastObservedAt: new Date('2026-08-27T10:00:45.000Z'),
    });

    await expect(
      service.requeueVerifiedNotAppliedEffect(ATTEMPT_ID, now),
    ).resolves.toBe(true);

    expect(attempt).toEqual(
      expect.objectContaining({
        status: ExecutionStepAttemptStatus.EXPIRED,
        finishReason: 'effect_verified_not_applied',
      }),
    );
    expect(step).toEqual(
      expect.objectContaining({
        status: ExecutionStepStatus.READY,
        currentAttemptId: null,
      }),
    );
    expect(operation).toEqual(
      expect.objectContaining({
        status: ExecutionOperationStatus.PREPARED,
        currentAttemptId: null,
      }),
    );
  });

  it('refuses to requeue an expired workspace effect without post-lease proof', async () => {
    const leaseExpiresAt = new Date('2026-08-27T10:00:30.000Z');
    attemptRepo.findOne.mockResolvedValue({
      ...runningAttempt(),
      claimedBy: LOCAL_TOOL_RUNTIME_WORKER_ID,
      leaseExpiresAt,
    });
    stepRepo.findOne.mockResolvedValue({
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
      work: { taskType: 'workspace_files.write' },
    });
    operationRepo.findOne.mockResolvedValue({
      ...dispatchedOperation(),
      recoveryClass: ExecutionOperationRecoveryClass.EFFECT_CHECKED,
    });
    executionRepo.findOne.mockResolvedValue({
      executionId: EXECUTION_ID,
      cancellationRequestedAt: null,
    });
    effectJournalRepo.findOne.mockResolvedValue({
      status: 'prepared',
      lastObservation: { effectStatus: 'not_applied' },
      lastObservedAt: new Date('2026-08-27T10:00:20.000Z'),
    });

    await expect(
      service.requeueVerifiedNotAppliedEffect(
        ATTEMPT_ID,
        new Date('2026-08-27T10:01:00.000Z'),
      ),
    ).resolves.toBe(false);
    expect(attemptRepo.save).not.toHaveBeenCalled();
  });

  it('fences an expired attempt and returns the step to ready', async () => {
    const attempt = {
      ...runningAttempt(),
      leaseExpiresAt: new Date(Date.now() - 1_000),
    };
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());

    await expect(service.expireAttempt(ATTEMPT_ID)).resolves.toBe(true);
    expect(attempt.status).toBe(ExecutionStepAttemptStatus.EXPIRED);
    expect(step.status).toBe(ExecutionStepStatus.READY);
    expect(step.currentAttemptId).toBeNull();
  });

  it('does not replay an ambiguous operation after its lease expires', async () => {
    const attempt = {
      ...runningAttempt(),
      leaseExpiresAt: new Date(Date.now() - 1_000),
    };
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    };
    const operation = {
      ...dispatchedOperation(),
      recoveryClass: ExecutionOperationRecoveryClass.NON_RESUMABLE,
    };
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      phase: null,
      error: null,
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(operation);
    executionRepo.findOne.mockResolvedValue(execution);

    await expect(service.expireAttempt(ATTEMPT_ID)).resolves.toBe(true);
    expect(step.status).toBe(ExecutionStepStatus.FAILED);
    expect(operation).toEqual(
      expect.objectContaining({
        status: ExecutionOperationStatus.UNKNOWN,
        currentAttemptId: null,
        error: expect.objectContaining({ code: 'effect_unknown' }),
      }),
    );
    expect(execution).toEqual(
      expect.objectContaining({
        status: ExecutionStatus.RUNNING,
        phase: 'terminal_pending_failed',
      }),
    );
  });

  it('stores a result before semantic processing and returns received', async () => {
    const received = jest.fn(() => {
      expect(transactionCommitted).toBe(true);
      expect(receiptRepo.save).toHaveBeenCalledTimes(1);
    });
    signal.subscribe(received);
    const attempt = runningAttempt();
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());

    const ack = await service.receiveResult({
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      workerId: WORKER_ID,
      result: {
        status: 'succeeded',
        stepKind: ExecutionStepKind.SERVICE,
      },
    });

    expect(ack.code).toBe('received');
    expect(ack.receiptId).toEqual(expect.any(String));
    expect(attempt.status).toBe(ExecutionStepAttemptStatus.RESULT_RECEIVED);
    expect(step.status).toBe(ExecutionStepStatus.RESULT_RECEIVED);
    expect(receiptRepo.save).toHaveBeenCalledTimes(1);
    expect(received).toHaveBeenCalledTimes(1);
  });

  it('accepts a canonical tool result only for its materialized plan', async () => {
    const attempt = runningAttempt();
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());

    const ack = await service.receiveResult({
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      workerId: WORKER_ID,
      result: {
        stepKind: ExecutionStepKind.TOOL,
        status: 'succeeded',
        output: {
          kind: ExecutionStepKind.TOOL,
          toolResult: {
            schemaVersion: 'tool-result/1',
            operationId: OPERATION_ID,
            toolCallId: TOOL_CALL_ID,
            status: 'succeeded',
            content: 'One match',
            structuredContent: { count: 1 },
            artifactRefs: [],
            sourceRefs: [],
            effects: [],
            error: null,
          },
        },
      },
    });

    expect(ack.code).toBe('received');
    expect(toolPlanRepo.findOneBy).toHaveBeenCalledWith({
      operationId: OPERATION_ID,
    });
  });

  it('accepts an expired local effect result only through durable recovery', async () => {
    const attempt = {
      ...runningAttempt(),
      claimedBy: LOCAL_TOOL_RUNTIME_WORKER_ID,
      leaseExpiresAt: new Date(Date.now() - 60_000),
    };
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
      work: { taskType: 'workspace_files.write' },
    };
    const operation = {
      ...dispatchedOperation(),
      operationKind: ExecutionOperationKind.TOOL_CALL,
      recoveryClass: ExecutionOperationRecoveryClass.EFFECT_CHECKED,
    };
    const toolResult = {
      schemaVersion: 'tool-result/1',
      operationId: OPERATION_ID,
      toolCallId: TOOL_CALL_ID,
      status: 'succeeded',
      content: 'Updated file: notes.md',
      structuredContent: { effectStatus: 'applied' },
      artifactRefs: [],
      sourceRefs: [],
      effects: [
        {
          effectClass: 'local_destructive',
          resourceKey: 'working-folder:agent:42:notes.md',
          status: 'applied',
        },
      ],
      error: null,
    };
    const input = {
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      workerId: LOCAL_TOOL_RUNTIME_WORKER_ID,
      result: {
        stepKind: ExecutionStepKind.TOOL,
        status: 'succeeded',
        output: { kind: ExecutionStepKind.TOOL, toolResult },
        artifactRefs: [],
        error: null,
      },
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(operation);
    effectJournalRepo.findOneBy.mockResolvedValue({
      status: 'verified',
      effectType: 'workspace_file_write',
      resourceKey: 'working-folder:agent:42:notes.md',
      intent: {
        schemaVersion: 'workspace-file-effect-intent/1',
        operation: 'write',
      },
      observation: { effectStatus: 'applied' },
    });

    await expect(service.receiveResult(input as any)).resolves.toEqual(
      expect.objectContaining({ code: 'stale_attempt' }),
    );
    await expect(
      service.receiveRecoveredEffectResult(input as any),
    ).resolves.toEqual(expect.objectContaining({ code: 'received' }));

    expect(effectJournalRepo.findOneBy).toHaveBeenCalledWith({
      executionId: EXECUTION_ID,
      effectKey: `workspace-file:${OPERATION_ID}`,
    });
    expect(attempt.status).toBe(ExecutionStepAttemptStatus.RESULT_RECEIVED);
    expect(step.status).toBe(ExecutionStepStatus.RESULT_RECEIVED);
  });

  it('rejects recovered effect evidence that disagrees with the result', async () => {
    const attempt = {
      ...runningAttempt(),
      claimedBy: LOCAL_TOOL_RUNTIME_WORKER_ID,
      leaseExpiresAt: new Date(Date.now() - 60_000),
    };
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
      work: { taskType: 'workspace_files.delete' },
    };
    operationRepo.findOne.mockResolvedValue({
      ...dispatchedOperation(),
      operationKind: ExecutionOperationKind.TOOL_CALL,
      recoveryClass: ExecutionOperationRecoveryClass.EFFECT_CHECKED,
    });
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    effectJournalRepo.findOneBy.mockResolvedValue({
      status: 'verified',
      effectType: 'workspace_file_delete',
      resourceKey: 'working-folder:agent:42:report.pdf',
      intent: {
        schemaVersion: 'workspace-file-effect-intent/1',
        operation: 'delete',
      },
      observation: { effectStatus: 'not_applied' },
    });

    const ack = await service.receiveRecoveredEffectResult({
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      workerId: LOCAL_TOOL_RUNTIME_WORKER_ID,
      result: {
        stepKind: ExecutionStepKind.TOOL,
        status: 'succeeded',
        output: {
          kind: ExecutionStepKind.TOOL,
          toolResult: {
            schemaVersion: 'tool-result/1',
            operationId: OPERATION_ID,
            toolCallId: TOOL_CALL_ID,
            status: 'succeeded',
            content: 'Deleted file',
            structuredContent: null,
            artifactRefs: [],
            sourceRefs: [],
            effects: [
              {
                effectClass: 'local_destructive',
                resourceKey: 'working-folder:agent:42:report.pdf',
                status: 'applied',
              },
            ],
            error: null,
          },
        },
      },
    } as any);

    expect(ack.code).toBe('stale_attempt');
    expect(receiptRepo.save).not.toHaveBeenCalled();
  });

  it('accepts a cancelled browser result before its lease expires', async () => {
    const attempt = runningAttempt();
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue({
      ...dispatchedOperation(),
      operationKind: ExecutionOperationKind.TOOL_CALL,
      recoveryClass: ExecutionOperationRecoveryClass.EFFECT_CHECKED,
    });
    const cancellationError = {
      code: 'execution_cancelled',
      message: 'Documents cancelled the assignment before the effect',
      retryable: false,
    };

    const ack = await service.receiveResult({
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      workerId: WORKER_ID,
      result: {
        stepKind: ExecutionStepKind.TOOL,
        status: 'cancelled',
        output: {
          kind: ExecutionStepKind.TOOL,
          toolResult: {
            schemaVersion: 'tool-result/1',
            operationId: OPERATION_ID,
            toolCallId: TOOL_CALL_ID,
            status: 'cancelled',
            content: '',
            structuredContent: null,
            artifactRefs: [],
            sourceRefs: [],
            effects: [
              {
                effectClass: 'external_reversible',
                resourceKey: 'browser:active-page',
                status: 'not_applied',
              },
            ],
            error: cancellationError,
          },
        },
        artifactRefs: [],
        error: cancellationError,
      },
    });

    expect(ack.code).toBe('received');
    expect(attempt.status).toBe(ExecutionStepAttemptStatus.RESULT_RECEIVED);
    expect(step.status).toBe(ExecutionStepStatus.RESULT_RECEIVED);
  });

  it('rejects disagreement between StepResult and ToolResult status', async () => {
    await expect(
      service.receiveResult({
        executionId: EXECUTION_ID,
        stepId: STEP_ID,
        operationId: OPERATION_ID,
        attemptId: ATTEMPT_ID,
        workerId: WORKER_ID,
        result: {
          stepKind: ExecutionStepKind.TOOL,
          status: 'failed',
          output: {
            kind: ExecutionStepKind.TOOL,
            toolResult: {
              schemaVersion: 'tool-result/1',
              operationId: OPERATION_ID,
              toolCallId: TOOL_CALL_ID,
              status: 'succeeded',
              content: 'One match',
              structuredContent: { count: 1 },
              artifactRefs: [],
              sourceRefs: [],
              effects: [],
              error: null,
            },
          },
        },
      }),
    ).rejects.toThrow('tool_result_status_mismatch');
    expect(receiptRepo.save).not.toHaveBeenCalled();
  });

  it('persists ToolResult as the canonical operation result', async () => {
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RESULT_RECEIVED,
      currentAttemptId: ATTEMPT_ID,
    };
    const attempt = {
      ...runningAttempt(),
      status: ExecutionStepAttemptStatus.RESULT_RECEIVED,
    };
    const operation = {
      ...dispatchedOperation(),
      operationKind: ExecutionOperationKind.TOOL_CALL,
    };
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      phase: null,
      result: null,
      error: null,
    };
    const toolResult = {
      schemaVersion: 'tool-result/1',
      operationId: OPERATION_ID,
      toolCallId: TOOL_CALL_ID,
      status: 'succeeded',
      content: 'One match',
      structuredContent: { count: 1 },
      artifactRefs: [],
      sourceRefs: [],
      effects: [],
      error: null,
    };
    manager.query
      .mockResolvedValueOnce([{ step_id: STEP_ID }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    stepRepo.findOneBy.mockResolvedValue(step);
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    receiptRepo.findOne.mockResolvedValue({
      result: {
        stepKind: ExecutionStepKind.TOOL,
        status: 'succeeded',
        output: { kind: ExecutionStepKind.TOOL, toolResult },
      },
    });
    executionRepo.findOne.mockResolvedValue(execution);
    operationRepo.findOne.mockResolvedValue(operation);

    await expect(service.processReceivedResults()).resolves.toBe(1);
    expect(operation).toEqual(
      expect.objectContaining({
        status: ExecutionOperationStatus.SUCCEEDED,
        result: toolResult,
        error: null,
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'operation.finished',
        operationId: OPERATION_ID,
        attemptId: ATTEMPT_ID,
        envelope: expect.objectContaining({
          stepId: STEP_ID,
          operationId: OPERATION_ID,
          toolCallId: TOOL_CALL_ID,
          attemptId: ATTEMPT_ID,
          payload: expect.objectContaining({
            operationKind: 'tool_call',
            status: 'succeeded',
            result: toolResult,
            error: null,
          }),
        }),
      }),
    );
  });

  it('closes a cancelled browser effect as not applied during cancellation', async () => {
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.TOOL,
      status: ExecutionStepStatus.RESULT_RECEIVED,
      currentAttemptId: ATTEMPT_ID,
    };
    const attempt = {
      ...runningAttempt(),
      status: ExecutionStepAttemptStatus.RESULT_RECEIVED,
    };
    const operation = {
      ...dispatchedOperation(),
      operationKind: ExecutionOperationKind.TOOL_CALL,
      recoveryClass: ExecutionOperationRecoveryClass.EFFECT_CHECKED,
    };
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      phase: 'cancellation_requested',
      cancellationRequestedAt: new Date(),
      result: null,
      error: null,
    };
    const cancellationError = {
      code: 'execution_cancelled',
      message: 'Documents cancelled the assignment before the effect',
      retryable: false,
    };
    const toolResult = {
      schemaVersion: 'tool-result/1',
      operationId: OPERATION_ID,
      toolCallId: TOOL_CALL_ID,
      status: 'cancelled',
      content: '',
      structuredContent: null,
      artifactRefs: [],
      sourceRefs: [],
      effects: [
        {
          effectClass: 'external_reversible',
          resourceKey: 'browser:active-page',
          status: 'not_applied',
        },
      ],
      error: cancellationError,
    };
    manager.query.mockResolvedValueOnce([{ step_id: STEP_ID }]);
    stepRepo.findOneBy.mockResolvedValue(step);
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    receiptRepo.findOne.mockResolvedValue({
      result: {
        stepKind: ExecutionStepKind.TOOL,
        status: 'cancelled',
        output: { kind: ExecutionStepKind.TOOL, toolResult },
        artifactRefs: [],
        error: cancellationError,
      },
    });
    executionRepo.findOne.mockResolvedValue(execution);
    operationRepo.findOne.mockResolvedValue(operation);

    await expect(service.processReceivedResults()).resolves.toBe(1);
    expect(step.status).toBe(ExecutionStepStatus.CANCELLED);
    expect(attempt).toEqual(
      expect.objectContaining({
        status: ExecutionStepAttemptStatus.CLOSED,
        finishReason: 'cancelled',
      }),
    );
    expect(operation).toEqual(
      expect.objectContaining({
        status: ExecutionOperationStatus.CANCELLED,
        result: toolResult,
        currentAttemptId: null,
      }),
    );
    expect(execution).toEqual(
      expect.objectContaining({
        status: ExecutionStatus.RUNNING,
        phase: 'terminal_pending_cancelled',
        error: null,
      }),
    );
  });

  it('releases dependents without finalizing while work remains', async () => {
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RESULT_RECEIVED,
      currentAttemptId: ATTEMPT_ID,
    };
    const attempt = {
      ...runningAttempt(),
      status: ExecutionStepAttemptStatus.RESULT_RECEIVED,
    };
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      phase: null,
      result: null,
    };
    manager.query
      .mockResolvedValueOnce([{ step_id: STEP_ID }])
      .mockResolvedValueOnce([{ step_id: 'dependent-step' }])
      .mockResolvedValueOnce([{ pending: 1 }])
      .mockResolvedValueOnce([]);
    stepRepo.findOneBy.mockResolvedValueOnce(step).mockResolvedValueOnce({
      stepId: 'dependent-step',
      status: ExecutionStepStatus.BLOCKED,
      version: 1,
      work: { taskType: 'next-step' },
    });
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    receiptRepo.findOne.mockResolvedValue({
      result: { status: 'succeeded', output: { value: 42 } },
    });
    executionRepo.findOne.mockResolvedValue(execution);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());

    await expect(service.processReceivedResults()).resolves.toBe(1);
    expect(step.status).toBe(ExecutionStepStatus.COMPLETED);
    expect(execution).toEqual(
      expect.objectContaining({
        status: ExecutionStatus.RUNNING,
        phase: null,
        result: null,
      }),
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('unresolved_dependency'),
      [STEP_ID],
    );
  });

  it('offers coordination only after the last step completes', async () => {
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RESULT_RECEIVED,
      currentAttemptId: ATTEMPT_ID,
    };
    const attempt = {
      ...runningAttempt(),
      status: ExecutionStepAttemptStatus.RESULT_RECEIVED,
    };
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      phase: null,
      result: null,
      error: { code: 'OLD_ERROR' },
    };
    manager.query
      .mockResolvedValueOnce([{ step_id: STEP_ID }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    stepRepo.findOneBy.mockResolvedValue(step);
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    receiptRepo.findOne.mockResolvedValue({
      result: { status: 'succeeded', output: { value: 42 } },
    });
    executionRepo.findOne.mockResolvedValue(execution);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());

    await expect(service.processReceivedResults()).resolves.toBe(1);
    expect(execution).toEqual(
      expect.objectContaining({
        status: ExecutionStatus.RUNNING,
        phase: 'coordination_pending',
        result: 42,
        error: null,
      }),
    );
  });

  it('persists a failed result as a terminal intent without bypassing the outbox', async () => {
    const step = {
      ...readyStep(),
      stepKind: ExecutionStepKind.INFERENCE,
      status: ExecutionStepStatus.RESULT_RECEIVED,
      currentAttemptId: ATTEMPT_ID,
    };
    const attempt = {
      ...runningAttempt(),
      status: ExecutionStepAttemptStatus.RESULT_RECEIVED,
    };
    const operation = {
      ...dispatchedOperation(),
      operationKind: ExecutionOperationKind.INFERENCE,
    };
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      phase: null,
      error: null,
    };
    manager.query
      .mockResolvedValueOnce([{ step_id: STEP_ID }])
      .mockResolvedValueOnce([]);
    stepRepo.findOneBy.mockResolvedValue(step);
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    receiptRepo.findOne.mockResolvedValue({
      result: {
        status: 'failed',
        output: {
          kind: 'inference',
          outcome: { kind: 'failed' },
        },
        usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
        inference: {
          effectiveModel: 'served',
          finishReason: 'stop',
          inferenceMs: 50,
        },
        error: { code: 'MODEL_FAILED', message: 'Model failed' },
      },
    });
    executionRepo.findOne.mockResolvedValue(execution);
    operationRepo.findOne.mockResolvedValue(operation);

    await expect(service.processReceivedResults()).resolves.toBe(1);
    expect(step.status).toBe(ExecutionStepStatus.FAILED);
    expect(operation.status).toBe(ExecutionOperationStatus.FAILED);
    expect(execution).toEqual(
      expect.objectContaining({
        status: ExecutionStatus.RUNNING,
        phase: 'terminal_pending_failed',
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'operation.finished',
        envelope: expect.objectContaining({
          payload: expect.objectContaining({
            operationKind: 'inference',
            status: 'failed',
            outcome: 'invalid',
            metrics: { promptTokens: 12, generatedTokens: 8, durationMs: 50 },
            inference: {
              effectiveModel: 'served',
              finishReason: 'stop',
              inferenceMs: 50,
              warnings: [],
            },
            error: { code: 'MODEL_FAILED', message: 'Model failed' },
          }),
        }),
      }),
    );
  });

  it('routes a failed result through required domain reconciliation', async () => {
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RESULT_RECEIVED,
      currentAttemptId: ATTEMPT_ID,
      finalizeOnFailure: true,
    };
    const attempt = {
      ...runningAttempt(),
      status: ExecutionStepAttemptStatus.RESULT_RECEIVED,
    };
    const operation = dispatchedOperation();
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      phase: null,
      error: null,
    };
    manager.query
      .mockResolvedValueOnce([{ step_id: STEP_ID }])
      .mockResolvedValueOnce([]);
    stepRepo.findOneBy.mockResolvedValue(step);
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    receiptRepo.findOne.mockResolvedValue({
      result: {
        status: 'failed',
        error: { code: 'MODEL_FAILED', message: 'Model failed' },
      },
    });
    executionRepo.findOne.mockResolvedValue(execution);
    operationRepo.findOne.mockResolvedValue(operation);

    await expect(service.processReceivedResults()).resolves.toBe(1);
    expect(execution).toEqual(
      expect.objectContaining({
        status: ExecutionStatus.RUNNING,
        phase: 'backend_failure_finalization',
        error: { code: 'MODEL_FAILED', message: 'Model failed' },
      }),
    );
  });

  it('does not revive an execution when a parallel result arrives late', async () => {
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RESULT_RECEIVED,
      currentAttemptId: ATTEMPT_ID,
    };
    const attempt = {
      ...runningAttempt(),
      status: ExecutionStepAttemptStatus.RESULT_RECEIVED,
    };
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.FAILED,
      phase: null,
      result: null,
      error: { code: 'WORKER_FAILED' },
    };
    manager.query
      .mockResolvedValueOnce([{ step_id: STEP_ID }])
      .mockResolvedValueOnce([]);
    stepRepo.findOneBy.mockResolvedValue(step);
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    receiptRepo.findOne.mockResolvedValue({
      result: { status: 'succeeded', output: { value: 42 } },
    });
    executionRepo.findOne.mockResolvedValue(execution);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());

    await expect(service.processReceivedResults()).resolves.toBe(1);
    expect(execution).toEqual(
      expect.objectContaining({
        status: ExecutionStatus.FAILED,
        phase: null,
        result: null,
        error: { code: 'WORKER_FAILED' },
      }),
    );
  });

  it('does not overwrite a durable terminal intent with a parallel success', async () => {
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RESULT_RECEIVED,
      currentAttemptId: ATTEMPT_ID,
    };
    const attempt = {
      ...runningAttempt(),
      status: ExecutionStepAttemptStatus.RESULT_RECEIVED,
    };
    const execution = {
      executionId: EXECUTION_ID,
      status: ExecutionStatus.RUNNING,
      phase: 'terminal_pending_failed',
      result: null,
      error: { code: 'WORKER_FAILED' },
    };
    manager.query
      .mockResolvedValueOnce([{ step_id: STEP_ID }])
      .mockResolvedValueOnce([]);
    stepRepo.findOneBy.mockResolvedValue(step);
    attemptRepo.findOneBy.mockResolvedValue(attempt);
    receiptRepo.findOne.mockResolvedValue({
      result: { status: 'succeeded', output: { value: 42 } },
    });
    executionRepo.findOne.mockResolvedValue(execution);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());

    await expect(service.processReceivedResults()).resolves.toBe(1);
    expect(execution).toEqual(
      expect.objectContaining({
        status: ExecutionStatus.RUNNING,
        phase: 'terminal_pending_failed',
        result: null,
        error: { code: 'WORKER_FAILED' },
      }),
    );
  });

  it('returns the original receipt for an identical retry', async () => {
    const hash = `sha256:${createHash('sha256')
      .update('{"status":"succeeded"}')
      .digest('hex')}`;
    receiptRepo.findOne.mockResolvedValue({
      receiptId: '018f1d8a-54d7-7d63-a1ee-5e9a6adca706',
      resultHash: hash,
    });

    const ack = await service.receiveResult({
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      workerId: WORKER_ID,
      result: { status: 'succeeded' },
    });

    expect(ack).toEqual(
      expect.objectContaining({
        code: 'duplicate',
        receiptId: '018f1d8a-54d7-7d63-a1ee-5e9a6adca706',
      }),
    );
    expect(attemptRepo.findOne).not.toHaveBeenCalled();
  });

  it('rejects a late result without mutating the current step', async () => {
    const received = jest.fn();
    signal.subscribe(received);
    const attempt = runningAttempt();
    const step = {
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: '018f1d8a-54d7-7d63-a1ee-5e9a6adca799',
    };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue(step);
    operationRepo.findOne.mockResolvedValue(dispatchedOperation());

    const ack = await service.receiveResult({
      executionId: EXECUTION_ID,
      stepId: STEP_ID,
      operationId: OPERATION_ID,
      attemptId: ATTEMPT_ID,
      workerId: WORKER_ID,
      result: {
        status: 'succeeded',
        stepKind: ExecutionStepKind.SERVICE,
      },
    });

    expect(ack.code).toBe('stale_attempt');
    expect(stepRepo.save).not.toHaveBeenCalled();
    expect(received).not.toHaveBeenCalled();
  });

  it('keeps start idempotent when the browser reconnects', async () => {
    const startedAt = new Date(Date.now() - 5_000);
    const heartbeatAt = new Date(Date.now() - 4_000);
    const attempt = { ...runningAttempt(), startedAt, heartbeatAt };
    attemptRepo.findOne.mockResolvedValue(attempt);
    stepRepo.findOne.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: ATTEMPT_ID,
    });

    await expect(service.startAttempt(ATTEMPT_ID, WORKER_ID)).resolves.toBe(
      attempt,
    );
    expect(attempt).toEqual(
      expect.objectContaining({ startedAt, heartbeatAt }),
    );
    expect(attemptRepo.save).not.toHaveBeenCalled();
  });

  it('rejects starting an attempt that is no longer current', async () => {
    attemptRepo.findOne.mockResolvedValue(runningAttempt());
    stepRepo.findOne.mockResolvedValue({
      ...readyStep(),
      status: ExecutionStepStatus.RUNNING,
      currentAttemptId: null,
    });

    await expect(service.startAttempt(ATTEMPT_ID, WORKER_ID)).rejects.toThrow(
      ConflictException,
    );
  });
});
