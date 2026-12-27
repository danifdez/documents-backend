import { forEachSequential } from '../utils/for-each-sequential';
import { readString } from '../utils/read-string';
import { compareStrings } from '../utils/compare-strings';
import {
  assertInferenceExchange,
  assertInferenceRuntimeCapture,
  INFERENCE_RUNTIME_KIND,
  INFERENCE_EXCHANGE_KIND,
} from './inference-capture';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  DataSource,
  EntityManager,
  In,
  LessThanOrEqual,
  MoreThan,
} from 'typeorm';
import { WorkerEntity } from '../worker/worker.entity';
import { WorkerKind } from '../worker/worker-kind.enum';
import {
  ClaimExecutionStepInput,
  GrantExecutionStepAttemptInput,
  ReceiveExecutionStepResultInput,
  OutputArtifactReceiptAck,
  StepAssignment,
  StepResultReceiptAck,
} from './execution-control-plane.types';
import { IncomingExecutionArtifact } from './execution.types';
import {
  assertAttemptTransition,
  assertStepTransition,
} from './execution-control-plane.transitions';
import { ExecutionResultReceiptEntity } from './execution-result-receipt.entity';
import { ExecutionStepAttemptStatus } from './execution-step-attempt-status.enum';
import { ExecutionStepAttemptEntity } from './execution-step-attempt.entity';
import { ExecutionStepDependencyEntity } from './execution-step-dependency.entity';
import { ExecutionStepEntity } from './execution-step.entity';
import { ExecutionStepStatus } from './execution-step-status.enum';
import { ExecutionContractValidator } from './execution-contract-validator';
import { ExecutionArtifactEntity } from './execution-artifact.entity';
import { ExecutionEntity } from './execution.entity';
import { ExecutionOperationEntity } from './execution-operation.entity';
import { ExecutionOperationRecoveryClass } from './execution-operation-recovery-class.enum';
import { ExecutionOperationStatus } from './execution-operation-status.enum';
import { ExecutionStatus } from './execution-status.enum';
import { releaseExecutionStepDependents } from './execution-step.service';
import {
  executionStepOutputValue,
  inferenceResultMetadata,
} from './execution-step-result';
import { ExecutionStepKind } from './execution-step-kind.enum';
import { ExecutionToolPlanEntity } from './execution-tool-plan.entity';
import { ToolResultContract } from './execution-tool.types';
import {
  AGENT_LOOP_TASK_TYPES,
  COORDINATION_PENDING_PHASE,
  isAgentLoopTaskType,
} from './execution.constants';
import { ExecutionEventEntity } from './execution-event.entity';
import {
  appendBackendExecutionEvent,
  nextBackendProducerSequence,
} from './execution-event.writer';
import { ProgressEvent, projectExecutionProgress } from './execution-progress';
import { ExecutionOperationKind } from './execution-operation-kind.enum';
import { recordLoadedSkillResource } from '../conversation/skill-activation';
import {
  LOCAL_TOOL_RUNTIME_WORKER_ID,
  SKILL_RESOURCE_LOAD_TOOL_NAME,
  WORKSPACE_FILE_DELETE_TOOL_NAME,
  WORKSPACE_FILE_WRITE_TOOL_NAME,
} from './execution-tool.constants';
import { ExecutionArtifactStorageService } from './execution-artifact-storage.service';
import { ExecutionWorkSignal } from './execution-work-signal';
import { ExecutionEffectJournalEntity } from './execution-effect-journal.entity';
import {
  defaultArtifactExpiry,
  earliestArtifactExpiry,
  mostRestrictedClassification,
} from './execution-artifact-policy';
import {
  EXECUTION_AGE_PRIORITY_INTERVAL_SECONDS,
  EXECUTION_DEADLINE_URGENCY_SECONDS,
} from './execution-scheduling-policy';

const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 15 * 60 * 1_000;
const MAX_CLAIM_WAIT_MS = 30_000;
const CLAIM_RETRY_INTERVAL_MS = 1_000;
const MAX_OUTPUT_ARTIFACT_BYTES = 8 * 1024 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECOVERABLE_LOCAL_EFFECT_TASKS = new Set<string>([
  WORKSPACE_FILE_WRITE_TOOL_NAME,
  WORKSPACE_FILE_DELETE_TOOL_NAME,
]);
const CANONICAL_INFERENCE_OUTCOMES = new Set([
  'tool_requests',
  'final_text',
  'structured_result',
  'invalid',
]);

export interface RecoverableLocalEffectAssignment {
  assignment: StepAssignment;
  cancellationRequested: boolean;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => compareStrings(left, right))
        .map(([key, child]) => [key, canonicalValue(child)]),
    );
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new BadRequestException('invalid_step_result');
  }
  return value;
}

function resultHash(result: Record<string, unknown>): string {
  const canonical = JSON.stringify(canonicalValue(result));
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

function toolResultFromStepResult(
  result: Record<string, unknown>,
): ToolResultContract | null {
  if (result.stepKind !== ExecutionStepKind.TOOL) return null;
  const output = result.output as Record<string, unknown> | undefined;
  return (output?.toolResult as ToolResultContract | undefined) ?? null;
}

function expectedStepResultStatus(
  toolStatus: ToolResultContract['status'],
  workerId: string,
): 'succeeded' | 'failed' | 'cancelled' {
  // Local tools return an acknowledgement even when a read cannot run
  // or confirmation is denied. The operation itself stays NOT_EXECUTED.
  if (
    toolStatus === 'not_executed' &&
    workerId === LOCAL_TOOL_RUNTIME_WORKER_ID
  )
    return 'succeeded';
  if (toolStatus === 'succeeded') return 'succeeded';
  if (toolStatus === 'cancelled') return 'cancelled';
  return 'failed';
}

function operationStatusForToolResult(
  toolStatus: ToolResultContract['status'],
): ExecutionOperationStatus {
  const statuses: Record<
    ToolResultContract['status'],
    ExecutionOperationStatus
  > = {
    succeeded: ExecutionOperationStatus.SUCCEEDED,
    failed: ExecutionOperationStatus.FAILED,
    cancelled: ExecutionOperationStatus.CANCELLED,
    unknown: ExecutionOperationStatus.UNKNOWN,
    not_executed: ExecutionOperationStatus.NOT_EXECUTED,
  };
  return statuses[toolStatus];
}

function operationKindForStep(
  stepKind: ExecutionStepKind,
): ExecutionOperationKind {
  if (stepKind === ExecutionStepKind.INFERENCE) {
    return ExecutionOperationKind.INFERENCE;
  }
  if (
    stepKind === ExecutionStepKind.TOOL ||
    stepKind === ExecutionStepKind.CODE
  ) {
    return ExecutionOperationKind.TOOL_CALL;
  }
  if (stepKind === ExecutionStepKind.VERIFICATION) {
    return ExecutionOperationKind.VERIFICATION;
  }
  return ExecutionOperationKind.ARTIFACT_PROCESSING;
}

function canonicalInferenceOutcome(value: unknown): string {
  const outcome = typeof value === 'string' ? value : 'invalid';
  return CANONICAL_INFERENCE_OUTCOMES.has(outcome) ? outcome : 'invalid';
}

@Injectable()
export class ExecutionAttemptService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly contractValidator: ExecutionContractValidator,
    private readonly artifactStorage: ExecutionArtifactStorageService,
    private readonly workSignal: ExecutionWorkSignal,
  ) {}

  async grantAttempt(
    input: GrantExecutionStepAttemptInput,
  ): Promise<ExecutionStepAttemptEntity> {
    this.assertLeaseDuration(input.leaseDurationMs);

    return await this.dataSource.transaction(async (manager) => {
      const stepRepo = manager.getRepository(ExecutionStepEntity);
      const step = await stepRepo.findOne({
        where: { stepId: input.stepId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!step) throw new NotFoundException('step_not_found');
      return this.grantLockedAttempt(manager, step, input);
    });
  }

  private eligibleWorker(
    worker: WorkerEntity | null,
    stepKinds: NonNullable<ClaimExecutionStepInput['stepKinds']>,
    capabilities: NonNullable<ClaimExecutionStepInput['capabilities']>,
  ): WorkerEntity {
    if (worker?.status !== 'online' || worker.revokedAt) {
      throw new ConflictException('worker_not_available');
    }
    if (
      worker.workerKind === WorkerKind.MODELS &&
      stepKinds.includes(ExecutionStepKind.TOOL)
    ) {
      throw new BadRequestException('models_tool_steps_not_allowed');
    }
    if (
      stepKinds.some((kind) => !worker.stepKinds.includes(kind)) ||
      capabilities.some(
        (capability) => !worker.capabilities.includes(capability),
      )
    ) {
      throw new BadRequestException('claim_capabilities_not_registered');
    }
    return worker;
  }

  async claimReadyStep(
    input: ClaimExecutionStepInput,
  ): Promise<StepAssignment | null> {
    this.assertLeaseDuration(input.leaseDurationMs);
    const stepKinds = [...new Set(input.stepKinds)];
    if (!stepKinds.length) throw new BadRequestException('missing_step_kinds');
    const capabilities = [...new Set(input.capabilities)];

    return await this.dataSource.transaction(async (manager) => {
      if (input.enforceRegisteredWorkerCapacity) {
        const worker = this.eligibleWorker(
          await manager.getRepository(WorkerEntity).findOne({
            where: { id: input.workerId },
            lock: { mode: 'pessimistic_write' },
          }),
          stepKinds,
          capabilities,
        );
        const activeAssignments = await manager
          .getRepository(ExecutionStepAttemptEntity)
          .count({
            where: {
              claimedBy: input.workerId,
              status: In([
                ExecutionStepAttemptStatus.LEASED,
                ExecutionStepAttemptStatus.RUNNING,
              ]),
              leaseExpiresAt: MoreThan(new Date()),
            },
          });
        if (activeAssignments >= worker.maximumConcurrency) return null;
      }
      const rows = await manager.query(
        `
          SELECT "step_id"
          FROM "execution_steps"
          WHERE "status" = 'ready'
            AND "available_at" <= now()
            AND ("deadline" IS NULL OR "deadline" > now())
            AND "step_kind" = ANY($1::text[])
            AND "required_capabilities" <@ $2::text[]
            AND (
              "step_kind" <> 'inference'
              OR "budget_reservation_id" IS NOT NULL
              OR "work" ->> 'taskType' IN (
                'context-input-map',
                'context-input-reduce'
              )
              OR NOT EXISTS (
                SELECT 1
                FROM "executions" governed_execution
                WHERE governed_execution."execution_id" = "execution_steps"."execution_id"
                  AND governed_execution."task_type" = ANY($6::text[])
              )
            )
            AND EXISTS (
              SELECT 1
              FROM "executions"
              WHERE "executions"."execution_id" = "execution_steps"."execution_id"
                AND "executions"."status" IN ('queued', 'running')
                AND "executions"."cancellation_requested_at" IS NULL
                AND (
                  $3::varchar IS NULL
                  OR "executions"."owner_principal" = $3::varchar
                )
            )
          ORDER BY (
            "priority"
            + floor(
                extract(epoch FROM (now() - "available_at")) / $4::numeric
              )
            + CASE
                WHEN "deadline" IS NULL THEN 0
                ELSE greatest(
                  0,
                  floor(
                    $5::numeric
                    - extract(epoch FROM ("deadline" - now()))
                  )
                )
              END
          ) DESC,
          "deadline" ASC NULLS LAST,
          "available_at",
          "created_at"
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        `,
        [
          stepKinds,
          capabilities,
          input.ownerPrincipal ?? null,
          EXECUTION_AGE_PRIORITY_INTERVAL_SECONDS,
          EXECUTION_DEADLINE_URGENCY_SECONDS,
          [...AGENT_LOOP_TASK_TYPES],
        ],
      );
      if (!rows.length) return null;

      const step = await manager.getRepository(ExecutionStepEntity).findOneBy({
        stepId: rows[0].step_id,
      });
      if (!step) return null;
      const attempt = await this.grantLockedAttempt(manager, step, input);
      const dependencies = await manager
        .getRepository(ExecutionStepDependencyEntity)
        .findBy({ stepId: step.stepId });
      const inputArtifactRefs = await this.assignmentArtifactRefs(
        manager,
        step,
        step.stepKind === ExecutionStepKind.TOOL
          ? 'ia-browser'
          : 'documents-models',
      );
      const assignment: StepAssignment = {
        schemaVersion: 'step-assignment/1',
        executionId: step.executionId,
        stepId: step.stepId,
        operationId: step.operationId,
        attemptId: attempt.attemptId,
        stepKind: step.stepKind,
        dependsOnStepIds: dependencies.map(
          (dependency) => dependency.dependsOnStepId,
        ),
        inputArtifactRefs,
        work: step.work,
        limits: { maxDurationMs: input.leaseDurationMs },
        deadline: (step.deadline && step.deadline < attempt.leaseExpiresAt
          ? step.deadline
          : attempt.leaseExpiresAt
        ).toISOString(),
      };
      this.contractValidator?.assertStepAssignment(
        assignment as unknown as Record<string, unknown>,
      );
      return assignment;
    });
  }

  async claimReadyStepWithWait(
    input: ClaimExecutionStepInput,
    waitTimeoutMs: number,
  ): Promise<StepAssignment | null> {
    if (
      !Number.isInteger(waitTimeoutMs) ||
      waitTimeoutMs < 0 ||
      waitTimeoutMs > MAX_CLAIM_WAIT_MS
    ) {
      throw new BadRequestException('invalid_claim_wait');
    }

    const deadline = Date.now() + waitTimeoutMs;
    return this.pollForAssignment(input, deadline);
  }

  private async pollForAssignment(
    input: ClaimExecutionStepInput,
    deadline: number,
  ): Promise<StepAssignment | null> {
    // Keep a bounded fallback for delayed work or another Backend instance.
    while (true) {
      const version = this.workSignal.readyVersion;
      const assignment = await this.claimReadyStep(input);
      const remaining = deadline - Date.now();
      if (assignment || remaining <= 0) return assignment;
      await this.workSignal.waitForReady(
        version,
        Math.min(CLAIM_RETRY_INTERVAL_MS, remaining),
      );
    }
  }

  startAttempt(
    attemptId: string,
    workerId: string,
  ): Promise<ExecutionStepAttemptEntity> {
    return this.dataSource.transaction(async (manager) => {
      const { attempt } = await this.lockCurrentAttempt(
        manager,
        attemptId,
        workerId,
      );
      if (attempt.leaseExpiresAt <= new Date()) {
        throw new ConflictException('lease_expired');
      }
      if (attempt.status === ExecutionStepAttemptStatus.RUNNING) {
        return attempt;
      }
      assertAttemptTransition(
        attempt.status,
        ExecutionStepAttemptStatus.RUNNING,
      );
      const now = new Date();
      attempt.status = ExecutionStepAttemptStatus.RUNNING;
      attempt.startedAt = now;
      attempt.heartbeatAt = now;
      return manager.getRepository(ExecutionStepAttemptEntity).save(attempt);
    });
  }

  async uploadOutputArtifact(
    attemptId: string,
    workerId: string,
    artifact: IncomingExecutionArtifact,
  ): Promise<OutputArtifactReceiptAck> {
    const acknowledgedAt = new Date();
    const ack = (
      code: OutputArtifactReceiptAck['code'],
    ): OutputArtifactReceiptAck => ({
      artifactId: artifact.artifactId,
      attemptId,
      code,
      acknowledgedAt,
    });
    const body = this.validateOutputArtifact(artifact);

    return await this.dataSource.transaction(async (manager) => {
      const attempt = await manager
        .getRepository(ExecutionStepAttemptEntity)
        .findOne({
          where: { attemptId },
          lock: { mode: 'pessimistic_write' },
        });
      if (attempt?.claimedBy !== workerId) {
        return ack('stale_attempt');
      }
      const step = await manager.getRepository(ExecutionStepEntity).findOneBy({
        stepId: attempt.stepId,
      });
      const isAttemptExpiredOrInactive = () =>
        attempt.leaseExpiresAt <= acknowledgedAt ||
        ![
          ExecutionStepAttemptStatus.LEASED,
          ExecutionStepAttemptStatus.RUNNING,
        ].includes(attempt.status);
      if (
        step?.currentAttemptId !== attemptId ||
        isAttemptExpiredOrInactive()
      ) {
        return ack('stale_attempt');
      }
      const execution = await manager
        .getRepository(ExecutionEntity)
        .findOneBy({ executionId: attempt.executionId });
      if (!execution) return ack('stale_attempt');

      const validateAndDetectSensitiveCapture = () => {
        if (artifact.kind === INFERENCE_EXCHANGE_KIND) {
          assertInferenceExchange(body, execution, step, attemptId);
        }
        return (
          artifact.kind === INFERENCE_EXCHANGE_KIND ||
          (artifact.kind === INFERENCE_RUNTIME_KIND &&
            assertInferenceRuntimeCapture(body, execution, step, attemptId))
        );
      };
      const sensitiveCapture = validateAndDetectSensitiveCapture();

      const acknowledgeExistingArtifact = (
        existing: ExecutionArtifactEntity,
      ) =>
        existing.rootExecutionId === execution.rootExecutionId &&
        existing.producedByAttemptId === attemptId &&
        existing.kind === artifact.kind &&
        existing.mediaType === artifact.mediaType &&
        existing.contentHash === artifact.contentHash &&
        Number(existing.size) === artifact.size
          ? ack('duplicate')
          : ack('artifact_conflict');
      const artifactRepo = manager.getRepository(ExecutionArtifactEntity);
      const existing = await artifactRepo.findOneBy({
        artifactId: artifact.artifactId,
      });
      if (existing) return acknowledgeExistingArtifact(existing);

      const isCancellationInEffect = () =>
        execution.status === ExecutionStatus.CANCELLED ||
        execution.cancellationRequestedAt ||
        step.status === ExecutionStepStatus.CANCELLED;
      if (isCancellationInEffect()) {
        return ack('stale_attempt');
      }

      const inputArtifactIds = (step.inputArtifactRefs ?? []).map(
        (ref) => ref.artifactId,
      );
      const inputArtifacts = inputArtifactIds.length
        ? await artifactRepo.findBy({
            artifactId: In(inputArtifactIds),
            rootExecutionId: execution.rootExecutionId,
          })
        : [];
      const collectInputSourceIds = () => {
        if (inputArtifacts.length !== new Set(inputArtifactIds).size) {
          throw new ConflictException('artifact_unavailable');
        }
        return [
          ...new Set(
            inputArtifacts.flatMap((input) => input.inputSourceIds ?? []),
          ),
        ];
      };
      const inputSourceIds = collectInputSourceIds();

      await this.artifactStorage.save(manager, {
        artifactId: artifact.artifactId,
        rootExecutionId: execution.rootExecutionId,
        kind: artifact.kind,
        contentHash: artifact.contentHash,
        size: String(artifact.size),
        mediaType: artifact.mediaType,
        encoding: 'identity',
        dataClassification: mostRestrictedClassification([
          sensitiveCapture ? 'sensitive' : 'workspace',
          ...inputArtifacts.map((input) => input.dataClassification),
        ]),
        redaction: { applied: false },
        retentionClass: 'operational',
        expiresAt: earliestArtifactExpiry([
          defaultArtifactExpiry('operational', acknowledgedAt),
          ...inputArtifacts.map((input) => input.expiresAt),
        ]),
        createdByEventId: null,
        producedByAttemptId: attemptId,
        inputSourceIds,
        derivedFromArtifactIds: inputArtifactIds,
        body,
      });
      return ack('received');
    });
  }

  async getInputArtifact(
    attemptId: string,
    workerId: string,
    artifactId: string,
  ): Promise<ExecutionArtifactEntity> {
    const attempt = await this.dataSource
      .getRepository(ExecutionStepAttemptEntity)
      .findOneBy({ attemptId });
    if (!attempt) throw new NotFoundException('attempt_not_found');
    const step = await this.dataSource
      .getRepository(ExecutionStepEntity)
      .findOneBy({ stepId: attempt.stepId });
    if (
      !step ||
      !this.canReadInputArtifact(step, attempt, workerId, artifactId)
    ) {
      throw new ConflictException('artifact_not_authorized');
    }

    const execution = await this.dataSource
      .getRepository(ExecutionEntity)
      .findOneBy({ executionId: attempt.executionId });
    if (!execution) throw new NotFoundException('execution_not_found');
    if (this.isArtifactReadCancelled(execution, step)) {
      throw new ConflictException('artifact_not_authorized');
    }
    const artifact = await this.dataSource
      .getRepository(ExecutionArtifactEntity)
      .createQueryBuilder('artifact')
      .addSelect('artifact.body')
      .where('artifact.artifact_id = :artifactId', { artifactId })
      .andWhere('artifact.root_execution_id = :rootExecutionId', {
        rootExecutionId: execution.rootExecutionId,
      })
      .getOne();
    if (!artifact) throw new NotFoundException('artifact_unavailable');
    await this.artifactStorage.hydrate(artifact);
    if (artifact.body === null) {
      throw new NotFoundException('artifact_unavailable');
    }
    return artifact;
  }

  private canReadInputArtifact(
    step: ExecutionStepEntity,
    attempt: ExecutionStepAttemptEntity,
    workerId: string,
    artifactId: string,
  ): boolean {
    return (
      attempt.claimedBy === workerId &&
      step.currentAttemptId === attempt.attemptId &&
      attempt.leaseExpiresAt > new Date() &&
      [
        ExecutionStepAttemptStatus.LEASED,
        ExecutionStepAttemptStatus.RUNNING,
      ].includes(attempt.status) &&
      step.inputArtifactRefs.some((ref) => ref.artifactId === artifactId)
    );
  }

  private isArtifactReadCancelled(
    execution: ExecutionEntity,
    step: ExecutionStepEntity,
  ): boolean {
    return (
      execution.status === ExecutionStatus.CANCELLED ||
      Boolean(execution.cancellationRequestedAt) ||
      step.status === ExecutionStepStatus.CANCELLED
    );
  }

  private async assignmentArtifactRefs(
    manager: EntityManager,
    step: ExecutionStepEntity,
    destination: 'documents-models' | 'ia-browser',
  ): Promise<StepAssignment['inputArtifactRefs']> {
    if (!step.inputArtifactRefs.length) return [];
    const execution = await manager
      .getRepository(ExecutionEntity)
      .findOneBy({ executionId: step.executionId });
    if (!execution) throw new ConflictException('artifact_unavailable');
    const ids = step.inputArtifactRefs.map((ref) => ref.artifactId);
    const artifacts = await manager
      .getRepository(ExecutionArtifactEntity)
      .findBy({
        artifactId: In(ids),
        rootExecutionId: execution.rootExecutionId,
      });
    const byId = new Map(
      artifacts.map((artifact) => [artifact.artifactId, artifact]),
    );
    const now = new Date();
    return step.inputArtifactRefs.map((ref) => {
      const artifact = byId.get(ref.artifactId);
      if (
        artifact?.contentState !== 'active' ||
        (artifact.expiresAt !== null && artifact.expiresAt <= now)
      ) {
        throw new ConflictException('artifact_unavailable');
      }
      return {
        ...ref,
        dataPolicy: {
          classification: artifact.dataClassification,
          allowedPurposes: ['execution'],
          allowedDestinations: [destination],
          retentionClass: artifact.retentionClass as
            'operational' | 'diagnostic' | 'evaluation',
          expiresAt: artifact.expiresAt?.toISOString() ?? null,
          sourceRefs: artifact.inputSourceIds,
        },
      };
    });
  }

  async renewAttemptLease(
    attemptId: string,
    workerId: string,
    leaseDurationMs: number,
  ): Promise<{
    leaseExpiresAt: Date;
    leaseRemainingMs: number;
    cancelled: boolean;
  }> {
    this.assertLeaseDuration(leaseDurationMs);
    return await this.dataSource.transaction(async (manager) => {
      const { attempt, step } = await this.lockCurrentAttempt(
        manager,
        attemptId,
        workerId,
      );
      const now = new Date();
      if (
        attempt.leaseExpiresAt <= now ||
        ![
          ExecutionStepAttemptStatus.LEASED,
          ExecutionStepAttemptStatus.RUNNING,
        ].includes(attempt.status)
      ) {
        throw new ConflictException('lease_expired');
      }
      const execution = await manager
        .getRepository(ExecutionEntity)
        .findOneBy({ executionId: attempt.executionId });
      const cancelled =
        execution?.status === ExecutionStatus.CANCELLED ||
        Boolean(execution?.cancellationRequestedAt) ||
        step.status === ExecutionStepStatus.CANCELLED ||
        (await this.hasUnavailableInputArtifacts(manager, step, now));
      if (cancelled) {
        return {
          leaseExpiresAt: attempt.leaseExpiresAt,
          leaseRemainingMs: Math.max(
            0,
            attempt.leaseExpiresAt.getTime() - now.getTime(),
          ),
          cancelled,
        };
      }

      const requestedExpiry = new Date(now.getTime() + leaseDurationMs);
      attempt.leaseExpiresAt =
        step.deadline && step.deadline < requestedExpiry
          ? step.deadline
          : requestedExpiry;
      if (attempt.leaseExpiresAt <= now) {
        throw new ConflictException('step_deadline_reached');
      }
      attempt.heartbeatAt = now;
      await manager.getRepository(ExecutionStepAttemptEntity).save(attempt);
      return {
        leaseExpiresAt: attempt.leaseExpiresAt,
        leaseRemainingMs: attempt.leaseExpiresAt.getTime() - now.getTime(),
        cancelled: false,
      };
    });
  }

  async readAttemptControl(
    attemptId: string,
    workerId: string,
  ): Promise<{
    cancelled: boolean;
    leaseExpiresAt: Date;
    deadline: Date | null;
  }> {
    const attempt = await this.dataSource
      .getRepository(ExecutionStepAttemptEntity)
      .findOneBy({ attemptId });
    if (attempt?.claimedBy !== workerId) {
      throw new NotFoundException('attempt_not_found');
    }
    const step = await this.dataSource
      .getRepository(ExecutionStepEntity)
      .findOneBy({ stepId: attempt.stepId });
    const execution = await this.dataSource
      .getRepository(ExecutionEntity)
      .findOneBy({ executionId: attempt.executionId });
    if (!step || !execution || step.currentAttemptId !== attempt.attemptId) {
      throw new ConflictException('attempt_not_current');
    }
    return {
      cancelled:
        execution.status === ExecutionStatus.CANCELLED ||
        Boolean(execution.cancellationRequestedAt) ||
        step.status === ExecutionStepStatus.CANCELLED ||
        (await this.hasUnavailableInputArtifacts(
          this.dataSource.manager,
          step,
          new Date(),
        )),
      leaseExpiresAt: attempt.leaseExpiresAt,
      deadline: step.deadline,
    };
  }

  private async hasUnavailableInputArtifacts(
    manager: EntityManager,
    step: ExecutionStepEntity,
    now: Date,
  ): Promise<boolean> {
    if (!(step.inputArtifactRefs ?? []).length) return false;
    const execution = await manager
      .getRepository(ExecutionEntity)
      .findOneBy({ executionId: step.executionId });
    if (!execution) return true;
    const ids = step.inputArtifactRefs.map((ref) => ref.artifactId);
    const artifacts = await manager
      .getRepository(ExecutionArtifactEntity)
      .findBy({
        artifactId: In(ids),
        rootExecutionId: execution.rootExecutionId,
      });
    return (
      artifacts.length !== ids.length ||
      artifacts.some(
        (artifact) =>
          artifact.contentState !== 'active' ||
          (artifact.expiresAt !== null && artifact.expiresAt <= now),
      )
    );
  }

  async findRecoverableLocalEffects(
    limit = 20,
    now = new Date(),
  ): Promise<RecoverableLocalEffectAssignment[]> {
    const rows = await this.dataSource.query(
      `
        SELECT attempt."attempt_id"
        FROM "execution_step_attempts" attempt
        JOIN "execution_steps" step
          ON step."step_id" = attempt."step_id"
        JOIN "execution_operations" operation
          ON operation."operation_id" = attempt."operation_id"
        JOIN "executions" execution
          ON execution."execution_id" = attempt."execution_id"
        WHERE attempt."claimed_by" = $1
          AND attempt."status" IN ('leased', 'running')
          AND attempt."lease_expires_at" <= $2
          AND step."status" = 'running'
          AND step."current_attempt_id" = attempt."attempt_id"
          AND operation."status" = 'dispatched'
          AND operation."current_attempt_id" = attempt."attempt_id"
          AND operation."recovery_class" = 'effect_checked'
          AND step."work" ->> 'taskType' = ANY($3::text[])
        ORDER BY attempt."lease_expires_at", attempt."attempt_id"
        LIMIT $4
      `,
      [
        LOCAL_TOOL_RUNTIME_WORKER_ID,
        now,
        [...RECOVERABLE_LOCAL_EFFECT_TASKS],
        limit,
      ],
    );
    const recovered: RecoverableLocalEffectAssignment[] = [];
    await forEachSequential(rows, async (row: { attempt_id: string }) => {
      const attempt = await this.dataSource
        .getRepository(ExecutionStepAttemptEntity)
        .findOneBy({ attemptId: String(row.attempt_id) });
      if (!attempt) return;
      const step = await this.dataSource
        .getRepository(ExecutionStepEntity)
        .findOneBy({ stepId: attempt.stepId });
      const execution = await this.dataSource
        .getRepository(ExecutionEntity)
        .findOneBy({ executionId: attempt.executionId });
      if (!step || !execution) return;
      const dependencies = await this.dataSource
        .getRepository(ExecutionStepDependencyEntity)
        .findBy({ stepId: step.stepId });
      recovered.push({
        assignment: {
          schemaVersion: 'step-assignment/1',
          executionId: step.executionId,
          stepId: step.stepId,
          operationId: step.operationId,
          attemptId: attempt.attemptId,
          stepKind: step.stepKind,
          dependsOnStepIds: dependencies.map(
            (dependency) => dependency.dependsOnStepId,
          ),
          inputArtifactRefs: await this.assignmentArtifactRefs(
            this.dataSource.manager,
            step,
            'documents-models',
          ),
          work: step.work,
          limits: {
            maxDurationMs: Math.max(
              0,
              attempt.leaseExpiresAt.getTime() -
                attempt.leaseGrantedAt.getTime(),
            ),
          },
          deadline: (step.deadline ?? attempt.leaseExpiresAt).toISOString(),
        },
        cancellationRequested:
          execution.status === ExecutionStatus.CANCELLED ||
          Boolean(execution.cancellationRequestedAt),
      });
    });
    return recovered;
  }

  requeueVerifiedNotAppliedEffect(
    attemptId: string,
    now = new Date(),
  ): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const attempt = await manager
        .getRepository(ExecutionStepAttemptEntity)
        .findOne({
          where: { attemptId },
          lock: { mode: 'pessimistic_write' },
        });
      if (
        attempt?.claimedBy !== LOCAL_TOOL_RUNTIME_WORKER_ID ||
        attempt.leaseExpiresAt > now ||
        ![
          ExecutionStepAttemptStatus.LEASED,
          ExecutionStepAttemptStatus.RUNNING,
        ].includes(attempt.status)
      ) {
        return false;
      }
      const step = await manager.getRepository(ExecutionStepEntity).findOne({
        where: { stepId: attempt.stepId },
        lock: { mode: 'pessimistic_write' },
      });
      const operation = await manager
        .getRepository(ExecutionOperationEntity)
        .findOne({
          where: { operationId: attempt.operationId },
          lock: { mode: 'pessimistic_write' },
        });
      const execution = await manager.getRepository(ExecutionEntity).findOne({
        where: { executionId: attempt.executionId },
        lock: { mode: 'pessimistic_write' },
      });
      const taskType = String(step?.work?.taskType ?? '');
      const journal = await manager
        .getRepository(ExecutionEffectJournalEntity)
        .findOne({
          where: {
            executionId: attempt.executionId,
            effectKey: `workspace-file:${attempt.operationId}`,
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (!step || !operation || !execution) {
        return false;
      }

      const isOperationEligibleForRequeue = () =>
        step.currentAttemptId === attemptId &&
        operation.currentAttemptId === attemptId &&
        operation.status === ExecutionOperationStatus.DISPATCHED &&
        operation.recoveryClass ===
          ExecutionOperationRecoveryClass.EFFECT_CHECKED &&
        RECOVERABLE_LOCAL_EFFECT_TASKS.has(taskType) &&
        [ExecutionStatus.QUEUED, ExecutionStatus.RUNNING].includes(
          execution.status,
        ) &&
        !execution.cancellationRequestedAt;

      const hasInvalidEffectObservation = () =>
        journal?.status !== 'prepared' ||
        journal.lastObservation?.effectStatus !== 'not_applied' ||
        !journal.lastObservedAt ||
        journal.lastObservedAt < attempt.leaseExpiresAt;

      if (!isOperationEligibleForRequeue() || hasInvalidEffectObservation()) {
        return false;
      }

      assertAttemptTransition(
        attempt.status,
        ExecutionStepAttemptStatus.EXPIRED,
      );
      assertStepTransition(step.status, ExecutionStepStatus.READY);
      attempt.status = ExecutionStepAttemptStatus.EXPIRED;
      attempt.finishedAt = now;
      attempt.finishReason = 'effect_verified_not_applied';
      step.status = ExecutionStepStatus.READY;
      step.currentAttemptId = null;
      step.version += 1;
      operation.status = ExecutionOperationStatus.PREPARED;
      operation.currentAttemptId = null;
      await manager.getRepository(ExecutionStepAttemptEntity).save(attempt);
      await manager.getRepository(ExecutionStepEntity).save(step);
      await manager.getRepository(ExecutionOperationEntity).save(operation);
      return true;
    });
  }

  expireAttempt(attemptId: string, now = new Date()): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const attemptRepo = manager.getRepository(ExecutionStepAttemptEntity);
      const attempt = await attemptRepo.findOne({
        where: { attemptId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !attempt ||
        attempt.leaseExpiresAt > now ||
        ![
          ExecutionStepAttemptStatus.LEASED,
          ExecutionStepAttemptStatus.RUNNING,
        ].includes(attempt.status)
      ) {
        return false;
      }
      const stepRepo = manager.getRepository(ExecutionStepEntity);
      const step = await stepRepo.findOne({
        where: { stepId: attempt.stepId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!step || step.currentAttemptId !== attempt.attemptId) return false;
      const operationRepo = manager.getRepository(ExecutionOperationEntity);
      const operation = await operationRepo.findOne({
        where: { operationId: step.operationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !operation ||
        operation.stepId !== step.stepId ||
        operation.currentAttemptId !== attempt.attemptId
      ) {
        throw new ConflictException('operation_attempt_mismatch');
      }

      assertAttemptTransition(
        attempt.status,
        ExecutionStepAttemptStatus.EXPIRED,
      );
      attempt.status = ExecutionStepAttemptStatus.EXPIRED;
      attempt.finishedAt = now;
      attempt.finishReason = 'lease_expired';
      step.currentAttemptId = null;
      step.version += 1;
      operation.currentAttemptId = null;
      const executionRepo = manager.getRepository(ExecutionEntity);
      const execution = await executionRepo.findOne({
        where: { executionId: step.executionId },
        lock: { mode: 'pessimistic_write' },
      });

      const applyExpiryOutcome = (): ExecutionEntity | null => {
        const cancellationRequested = Boolean(
          execution?.cancellationRequestedAt,
        );
        const safelyReplayable = [
          ExecutionOperationRecoveryClass.READ_ONLY_REPLAYABLE,
          ExecutionOperationRecoveryClass.IDEMPOTENT,
        ].includes(operation.recoveryClass);
        if (cancellationRequested && safelyReplayable) {
          assertStepTransition(step.status, ExecutionStepStatus.CANCELLED);
          step.status = ExecutionStepStatus.CANCELLED;
          operation.status = ExecutionOperationStatus.CANCELLED;
          operation.finishedAt = now;
          execution!.phase = 'terminal_pending_cancelled';
          return execution!;
        }
        if (safelyReplayable) {
          assertStepTransition(step.status, ExecutionStepStatus.READY);
          step.status = ExecutionStepStatus.READY;
          operation.status = ExecutionOperationStatus.PREPARED;
          return null;
        }
        assertStepTransition(step.status, ExecutionStepStatus.FAILED);
        const error = {
          code: 'effect_unknown',
          message: 'The dispatched operation could not be recovered safely',
          attemptId: attempt.attemptId,
        };
        step.status = ExecutionStepStatus.FAILED;
        step.error = error;
        operation.status = ExecutionOperationStatus.UNKNOWN;
        operation.error = error;
        operation.finishedAt = now;
        if (execution && !this.isTerminalExecution(execution.status)) {
          execution.phase = 'terminal_pending_failed';
          execution.error = error;
          return execution;
        }
        return null;
      };

      const executionToSave = applyExpiryOutcome();
      if (executionToSave) await executionRepo.save(executionToSave);
      await attemptRepo.save(attempt);
      await stepRepo.save(step);
      await operationRepo.save(operation);
      return true;
    });
  }

  async expireStaleAttempts(now = new Date(), limit = 100): Promise<number> {
    const attempts = await this.dataSource
      .getRepository(ExecutionStepAttemptEntity)
      .find({
        where: {
          status: In([
            ExecutionStepAttemptStatus.LEASED,
            ExecutionStepAttemptStatus.RUNNING,
          ]),
          leaseExpiresAt: LessThanOrEqual(now),
        },
        order: { leaseExpiresAt: 'ASC' },
        take: limit,
      });
    let expired = 0;
    await forEachSequential(attempts, async (attempt) => {
      if (await this.expireAttempt(attempt.attemptId, now)) expired += 1;
    });
    return expired;
  }

  async receiveResult(
    input: ReceiveExecutionStepResultInput,
  ): Promise<StepResultReceiptAck> {
    return this.receiveResultWithPolicy(input, false);
  }

  async receiveRecoveredEffectResult(
    input: ReceiveExecutionStepResultInput,
  ): Promise<StepResultReceiptAck> {
    return this.receiveResultWithPolicy(input, true);
  }

  private async receiveResultWithPolicy(
    input: ReceiveExecutionStepResultInput,
    allowExpiredLocalEffect: boolean,
  ): Promise<StepResultReceiptAck> {
    this.contractValidator?.assertStepResult(input.result);
    const canonicalToolResult = toolResultFromStepResult(input.result);
    if (input.result.stepKind === ExecutionStepKind.TOOL) {
      if (!canonicalToolResult) {
        throw new BadRequestException('canonical_tool_result_required');
      }
      this.contractValidator?.assertToolResult(
        canonicalToolResult as unknown as Record<string, unknown>,
      );
      if (
        input.result.status !==
        expectedStepResultStatus(canonicalToolResult.status, input.workerId)
      ) {
        throw new BadRequestException('tool_result_status_mismatch');
      }
    }
    const hash = resultHash(input.result);
    const acknowledgedAt = new Date();
    const ack = (
      code: StepResultReceiptAck['code'],
      receiptId?: string,
    ): StepResultReceiptAck => ({
      schemaVersion: 'step-result-ack/1',
      executionId: input.executionId,
      stepId: input.stepId,
      operationId: input.operationId,
      attemptId: input.attemptId,
      code,
      ...(receiptId ? { receiptId } : {}),
      acknowledgedAt,
    });

    const result = await this.dataSource.transaction(async (manager) => {
      const receiptRepo = manager.getRepository(ExecutionResultReceiptEntity);
      const existing = await receiptRepo.findOne({
        where: { attemptId: input.attemptId },
        lock: { mode: 'pessimistic_read' },
      });
      if (existing) {
        return existing.resultHash === hash
          ? ack('duplicate', existing.receiptId)
          : ack('result_conflict');
      }

      const attemptRepo = manager.getRepository(ExecutionStepAttemptEntity);
      const attempt = await attemptRepo.findOne({
        where: { attemptId: input.attemptId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!attempt) return ack('rejected');
      const stepRepo = manager.getRepository(ExecutionStepEntity);
      const step = await stepRepo.findOne({
        where: { stepId: input.stepId },
        lock: { mode: 'pessimistic_write' },
      });
      const operation = await manager
        .getRepository(ExecutionOperationEntity)
        .findOne({
          where: { operationId: input.operationId },
          lock: { mode: 'pessimistic_write' },
        });
      const toolPlan = canonicalToolResult
        ? await manager.getRepository(ExecutionToolPlanEntity).findOneBy({
            operationId: input.operationId,
          })
        : null;
      const toolIdentityMatches = canonicalToolResult
        ? toolPlan?.stepId === input.stepId &&
          toolPlan.toolCallId === canonicalToolResult.toolCallId &&
          canonicalToolResult.operationId === input.operationId
        : true;
      const identityMatches =
        attempt.executionId === input.executionId &&
        attempt.stepId === input.stepId &&
        attempt.operationId === input.operationId &&
        attempt.claimedBy === input.workerId &&
        input.result.stepKind === step?.stepKind &&
        operation?.executionId === input.executionId &&
        operation.stepId === input.stepId &&
        toolIdentityMatches;
      if (!identityMatches || !step || !operation) return ack('rejected');
      const recoveredLocalEffect =
        allowExpiredLocalEffect &&
        canonicalToolResult &&
        (await this.isAuthorizedRecoveredLocalEffect(
          manager,
          attempt,
          step,
          operation,
          canonicalToolResult,
          acknowledgedAt,
        ));
      if (
        step.currentAttemptId !== attempt.attemptId ||
        operation.currentAttemptId !== attempt.attemptId ||
        operation.status !== ExecutionOperationStatus.DISPATCHED ||
        (attempt.leaseExpiresAt <= acknowledgedAt && !recoveredLocalEffect) ||
        ![
          ExecutionStepAttemptStatus.LEASED,
          ExecutionStepAttemptStatus.RUNNING,
        ].includes(attempt.status)
      ) {
        return ack('stale_attempt');
      }

      const outputArtifactRefs = await this.validateResultArtifactRefs(
        manager,
        input.attemptId,
        input.result['artifactRefs'],
      );

      assertAttemptTransition(
        attempt.status,
        ExecutionStepAttemptStatus.RESULT_RECEIVED,
      );
      assertStepTransition(step.status, ExecutionStepStatus.RESULT_RECEIVED);
      const receipt = receiptRepo.create({
        receiptId: randomUUID(),
        executionId: input.executionId,
        stepId: input.stepId,
        operationId: input.operationId,
        attemptId: input.attemptId,
        schemaVersion: 'step-result/1',
        resultHash: hash,
        result: input.result,
        receivedAt: acknowledgedAt,
      });
      await receiptRepo.save(receipt);
      attempt.status = ExecutionStepAttemptStatus.RESULT_RECEIVED;
      attempt.resultReceiptId = receipt.receiptId;
      step.status = ExecutionStepStatus.RESULT_RECEIVED;
      step.outputArtifactRefs = outputArtifactRefs;
      step.version += 1;
      await attemptRepo.save(attempt);
      await stepRepo.save(step);
      return ack('received', receipt.receiptId);
    });
    // Wake the coordinator only after the receipt transaction has committed.
    if (result.code === 'received' || result.code === 'duplicate') {
      this.workSignal.notify();
    }
    return result;
  }

  private async isAuthorizedRecoveredLocalEffect(
    manager: EntityManager,
    attempt: ExecutionStepAttemptEntity,
    step: ExecutionStepEntity,
    operation: ExecutionOperationEntity,
    result: ToolResultContract,
    now: Date,
  ): Promise<boolean> {
    const taskType = readString(step.work?.taskType);
    if (
      this.failsLocalEffectEligibility(
        attempt,
        operation,
        taskType,
        result,
        now,
      )
    ) {
      return false;
    }
    const journal = await manager
      .getRepository(ExecutionEffectJournalEntity)
      .findOneBy({
        executionId: attempt.executionId,
        effectKey: `workspace-file:${attempt.operationId}`,
      });
    return this.matchesRecoveredEffectJournal(journal, taskType, result);
  }

  private failsLocalEffectEligibility(
    attempt: ExecutionStepAttemptEntity,
    operation: ExecutionOperationEntity,
    taskType: ReturnType<typeof readString>,
    result: ToolResultContract,
    now: Date,
  ): boolean {
    return (
      attempt.claimedBy !== LOCAL_TOOL_RUNTIME_WORKER_ID ||
      attempt.leaseExpiresAt > now ||
      operation.recoveryClass !==
        ExecutionOperationRecoveryClass.EFFECT_CHECKED ||
      !RECOVERABLE_LOCAL_EFFECT_TASKS.has(taskType) ||
      result.effects.length !== 1
    );
  }

  private matchesRecoveredEffectJournal(
    journal: ExecutionEffectJournalEntity | null,
    taskType: ReturnType<typeof readString>,
    result: ToolResultContract,
  ): boolean {
    if (
      !journal ||
      !['verified', 'inconclusive'].includes(journal.status) ||
      !journal.observation
    ) {
      return false;
    }
    const operation =
      taskType === WORKSPACE_FILE_WRITE_TOOL_NAME ? 'write' : 'delete';
    return (
      journal.effectType === `workspace_file_${operation}` &&
      journal.resourceKey === result.effects[0].resourceKey &&
      journal.intent?.schemaVersion === 'workspace-file-effect-intent/1' &&
      journal.intent?.operation === operation &&
      journal.observation.effectStatus === result.effects[0].status
    );
  }

  private hasInvalidOutputArtifactMetadata(
    artifact: IncomingExecutionArtifact,
  ): boolean {
    return (
      !UUID_PATTERN.test(String(artifact.artifactId ?? '')) ||
      typeof artifact.kind !== 'string' ||
      !artifact.kind.trim() ||
      artifact.kind.length > 80 ||
      !/^sha256:[0-9a-f]{64}$/.test(String(artifact.contentHash ?? '')) ||
      !Number.isInteger(artifact.size) ||
      artifact.size < 0 ||
      artifact.size > MAX_OUTPUT_ARTIFACT_BYTES
    );
  }

  private validateOutputArtifact(artifact: IncomingExecutionArtifact): Buffer {
    if (
      !artifact ||
      this.hasInvalidOutputArtifactMetadata(artifact) ||
      artifact.mediaType !== 'application/json' ||
      typeof artifact.bodyBase64 !== 'string'
    ) {
      throw new BadRequestException('invalid_output_artifact');
    }
    const body = Buffer.from(artifact.bodyBase64, 'base64');
    if (
      body.toString('base64') !== artifact.bodyBase64 ||
      body.length !== artifact.size ||
      `sha256:${createHash('sha256').update(body).digest('hex')}` !==
        artifact.contentHash
    ) {
      throw new BadRequestException('output_artifact_integrity_mismatch');
    }
    return body;
  }

  private async validateResultArtifactRefs(
    manager: EntityManager,
    attemptId: string,
    value: unknown,
  ): Promise<ExecutionStepEntity['outputArtifactRefs']> {
    const refs = Array.isArray(value) ? value : [];
    if (refs.length > 100) {
      throw new BadRequestException('too_many_result_artifacts');
    }
    const hasInvalidRef = (ref: Record<string, unknown>): boolean =>
      typeof ref.role !== 'string' ||
      !ref.role.trim() ||
      typeof ref.artifactId !== 'string' ||
      !UUID_PATTERN.test(ref.artifactId) ||
      (ref.revision !== undefined &&
        (!Number.isInteger(ref.revision) || Number(ref.revision) < 1));

    const normalized = refs.map((value) => {
      if (!value || typeof value !== 'object') {
        throw new BadRequestException('invalid_result_artifact_ref');
      }
      const ref = value as Record<string, unknown>;
      if (hasInvalidRef(ref)) {
        throw new BadRequestException('invalid_result_artifact_ref');
      }
      return {
        role: (ref.role as string).trim(),
        artifactId: ref.artifactId as string,
        ...(ref.revision === undefined
          ? {}
          : { revision: Number(ref.revision) }),
      };
    });
    const ids = normalized.map((ref) => ref.artifactId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException('duplicate_result_artifact_ref');
    }
    if (!ids.length) return normalized;
    const artifacts = await manager
      .getRepository(ExecutionArtifactEntity)
      .findBy({ artifactId: In(ids) });
    const ownedIds = new Set(
      artifacts
        .filter((artifact) => artifact.producedByAttemptId === attemptId)
        .map((artifact) => artifact.artifactId),
    );
    if (ids.some((id) => !ownedIds.has(id))) {
      throw new BadRequestException('result_artifact_not_owned_by_attempt');
    }
    return normalized;
  }

  async processReceivedResults(limit = 20): Promise<number> {
    let processed = 0;
    while (processed < limit) {
      let released = 0;
      const found = await this.dataSource.transaction(async (manager) => {
        const loadPendingResult = async () => {
          const rows = await manager.query(`
            SELECT "step_id"
            FROM "execution_steps"
            WHERE "status" = 'result_received'
            ORDER BY "updated_at"
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          `);
          if (!rows.length) return null;

          const stepRepo = manager.getRepository(ExecutionStepEntity);
          const step = await stepRepo.findOneBy({ stepId: rows[0].step_id });
          if (!step?.currentAttemptId) return null;
          const attemptRepo = manager.getRepository(ExecutionStepAttemptEntity);
          const attempt = await attemptRepo.findOneBy({
            attemptId: step.currentAttemptId,
          });
          const receipt = await manager
            .getRepository(ExecutionResultReceiptEntity)
            .findOne({
              where: { attemptId: step.currentAttemptId },
              order: { receivedAt: 'DESC' },
            });
          const executionRepo = manager.getRepository(ExecutionEntity);
          const execution = await executionRepo.findOne({
            where: { executionId: step.executionId },
            lock: { mode: 'pessimistic_write' },
          });
          if (!attempt || !receipt || !execution) {
            throw new ConflictException('incomplete_result_receipt');
          }
          const operationRepo = manager.getRepository(ExecutionOperationEntity);
          const operation = await operationRepo.findOne({
            where: { operationId: step.operationId },
            lock: { mode: 'pessimistic_write' },
          });
          if (
            !operation ||
            operation.stepId !== step.stepId ||
            operation.currentAttemptId !== attempt.attemptId ||
            operation.status !== ExecutionOperationStatus.DISPATCHED
          ) {
            throw new ConflictException('operation_attempt_mismatch');
          }
          return {
            stepRepo,
            step,
            attemptRepo,
            attempt,
            receipt,
            executionRepo,
            execution,
            operationRepo,
            operation,
          };
        };

        const interpretResult = async (
          receipt: ExecutionResultReceiptEntity,
          operation: ExecutionOperationEntity,
        ) => {
          const result = receipt.result as Record<string, unknown>;
          const status = result.status;
          const canonicalToolResult = toolResultFromStepResult(result);
          const toolPlan = canonicalToolResult
            ? await manager.getRepository(ExecutionToolPlanEntity).findOneBy({
                operationId: operation.operationId,
              })
            : null;
          const acceptedStatus =
            canonicalToolResult?.status ?? readString(status, 'failed');
          const acceptedError = canonicalToolResult
            ? canonicalToolResult.error
            : (result.error as Record<string, unknown> | null | undefined);
          return {
            result,
            canonicalToolResult,
            toolPlan,
            acceptedStatus,
            acceptedError,
          };
        };

        const pending = await loadPendingResult();
        if (pending === null) return false;
        const {
          stepRepo,
          step,
          attemptRepo,
          attempt,
          receipt,
          executionRepo,
          execution,
          operationRepo,
          operation,
        } = pending;
        const {
          result,
          canonicalToolResult,
          toolPlan,
          acceptedStatus,
          acceptedError,
        } = await interpretResult(receipt, operation);
        const finishedAt = new Date();
        const executionHasTerminalIntent = this.applyAcceptedStepResult(
          execution,
          step,
          operation,
          acceptedStatus,
          result,
          canonicalToolResult,
          acceptedError,
        );
        assertAttemptTransition(
          attempt.status,
          ExecutionStepAttemptStatus.CLOSED,
        );
        attempt.status = ExecutionStepAttemptStatus.CLOSED;
        attempt.finishedAt = finishedAt;
        attempt.finishReason = acceptedStatus;
        operation.currentAttemptId = null;
        operation.finishedAt = finishedAt;
        step.version += 1;
        if (
          acceptedStatus === 'succeeded' &&
          canonicalToolResult &&
          toolPlan?.toolName === SKILL_RESOURCE_LOAD_TOOL_NAME
        ) {
          await this.recordAcceptedSkillResource(
            manager,
            execution.executionId,
            operation.operationId,
            canonicalToolResult,
            toolPlan,
          );
        }
        await attemptRepo.save(attempt);
        await stepRepo.save(step);
        await operationRepo.save(operation);
        await this.appendOperationFinished(
          manager,
          execution,
          step,
          attempt,
          operation,
          {
            toolResult: canonicalToolResult,
            stepResult: result,
            error: acceptedError ?? null,
          },
        );
        if (
          step.status === ExecutionStepStatus.COMPLETED &&
          !executionHasTerminalIntent
        ) {
          released = await releaseExecutionStepDependents(
            manager,
            step.stepId,
            this.artifactStorage,
          );
          const remaining = await manager.query(
            `
              SELECT 1
              FROM "execution_steps"
              WHERE "execution_id" = $1
                AND "status" NOT IN ('completed', 'failed', 'cancelled')
              LIMIT 1
            `,
            [execution.executionId],
          );
          execution.status = ExecutionStatus.RUNNING;
          execution.phase = remaining.length
            ? null
            : COORDINATION_PENDING_PHASE;
          if (!remaining.length) {
            execution.result = executionStepOutputValue(
              result.output,
              execution.taskType,
            );
            execution.error = null;
          }
        }
        await executionRepo.save(execution);
        return true;
      });
      if (!found) break;
      if (released > 0) this.workSignal.notifyReady();
      processed += 1;
    }
    return processed;
  }

  private applyAcceptedStepResult(
    execution: ExecutionEntity,
    step: ExecutionStepEntity,
    operation: ExecutionOperationEntity,
    acceptedStatus: string,
    result: Record<string, unknown>,
    canonicalToolResult: ToolResultContract | null,
    acceptedError:
      Record<string, unknown> | ToolResultContract['error'] | null | undefined,
  ): boolean {
    const executionWasTerminal = [
      ExecutionStatus.COMPLETED,
      ExecutionStatus.FAILED,
      ExecutionStatus.CANCELLED,
    ].includes(execution.status);
    const cancellationRequested = Boolean(execution.cancellationRequestedAt);
    const executionHasTerminalIntent =
      executionWasTerminal ||
      cancellationRequested ||
      [
        'terminal_pending_failed',
        'terminal_pending_cancelled',
        'backend_failure_finalization',
        'domain_failure_finalization',
      ].includes(execution.phase ?? '');
    const toolOperationStatus =
      canonicalToolResult &&
      operationStatusForToolResult(canonicalToolResult.status);
    if (['succeeded', 'not_executed'].includes(acceptedStatus)) {
      this.applyAcceptedStepCompletion(
        step,
        operation,
        result,
        canonicalToolResult,
        toolOperationStatus,
      );
    } else {
      this.applyAcceptedStepCancellationOrFailure(
        execution,
        step,
        operation,
        acceptedStatus,
        canonicalToolResult,
        acceptedError,
        { toolOperationStatus, executionHasTerminalIntent },
      );
    }
    if (cancellationRequested && !executionWasTerminal) {
      this.reconcileResultDuringCancellation(
        execution,
        acceptedStatus,
        acceptedError,
      );
    }
    return executionHasTerminalIntent;
  }

  private applyAcceptedStepCompletion(
    step: ExecutionStepEntity,
    operation: ExecutionOperationEntity,
    result: Record<string, unknown>,
    canonicalToolResult: ToolResultContract | null,
    toolOperationStatus: ReturnType<typeof operationStatusForToolResult> | null,
  ): void {
    assertStepTransition(step.status, ExecutionStepStatus.COMPLETED);
    step.status = ExecutionStepStatus.COMPLETED;
    step.result = result.output ?? null;
    operation.status =
      toolOperationStatus ?? ExecutionOperationStatus.SUCCEEDED;
    operation.result = canonicalToolResult ?? result.output ?? null;
    operation.error = null;
  }

  private applyAcceptedStepCancellationOrFailure(
    execution: ExecutionEntity,
    step: ExecutionStepEntity,
    operation: ExecutionOperationEntity,
    acceptedStatus: string,
    canonicalToolResult: ToolResultContract | null,
    acceptedError:
      Record<string, unknown> | ToolResultContract['error'] | null | undefined,
    options: {
      toolOperationStatus: ReturnType<
        typeof operationStatusForToolResult
      > | null;
      executionHasTerminalIntent: boolean;
    },
  ): void {
    const { toolOperationStatus, executionHasTerminalIntent } = options;
    if (acceptedStatus === 'cancelled') {
      assertStepTransition(step.status, ExecutionStepStatus.CANCELLED);
      step.status = ExecutionStepStatus.CANCELLED;
      operation.status = ExecutionOperationStatus.CANCELLED;
      operation.result = canonicalToolResult;
      operation.error = acceptedError ?? null;
      if (!executionHasTerminalIntent) {
        execution.phase = 'terminal_pending_cancelled';
      }
    } else {
      assertStepTransition(step.status, ExecutionStepStatus.FAILED);
      step.status = ExecutionStepStatus.FAILED;
      step.error = acceptedError as Record<string, unknown>;
      operation.status = toolOperationStatus ?? ExecutionOperationStatus.FAILED;
      operation.result = canonicalToolResult;
      operation.error = acceptedError as Record<string, unknown>;
      if (!executionHasTerminalIntent) {
        execution.error = acceptedError;
        execution.phase = step.finalizeOnFailure
          ? 'backend_failure_finalization'
          : 'terminal_pending_failed';
      }
    }
  }

  private reconcileResultDuringCancellation(
    execution: ExecutionEntity,
    status: string,
    error: unknown,
  ): void {
    if (['succeeded', 'cancelled', 'not_executed'].includes(status)) {
      execution.phase = 'terminal_pending_cancelled';
      return;
    }
    execution.phase = 'terminal_pending_failed';
    execution.error = error ?? {
      code: 'operation_failed_during_cancellation',
      message: 'An operation failed while cancellation was pending',
    };
  }

  private async recordAcceptedSkillResource(
    manager: EntityManager,
    executionId: string,
    operationId: string,
    canonicalToolResult: ToolResultContract,
    toolPlan: ExecutionToolPlanEntity,
  ): Promise<void> {
    const loaded = canonicalToolResult.structuredContent as Record<
      string,
      unknown
    > | null;
    const planned = toolPlan.plan.normalizedArguments as Record<
      string,
      unknown
    >;
    if (
      loaded?.schemaVersion !== 'skill-resource/1' ||
      loaded.skillId !== planned.skillId ||
      loaded.skillVersion !== planned.skillVersion ||
      loaded.resourceId !== planned.resourceId ||
      loaded.contentHash !== planned.resourceContentHash
    ) {
      throw new ConflictException('skill_resource_result_mismatch');
    }
    await recordLoadedSkillResource(manager, executionId, {
      skillId: readString(planned.skillId),
      skillVersion: readString(planned.skillVersion),
      skillContentHash: readString(planned.skillContentHash),
      resourceId: readString(planned.resourceId),
      resourceContentHash: readString(planned.resourceContentHash),
      operationId,
    });
  }

  private async lockCurrentAttempt(
    manager: EntityManager,
    attemptId: string,
    workerId: string,
  ): Promise<{
    attempt: ExecutionStepAttemptEntity;
    step: ExecutionStepEntity;
  }> {
    const attempt = await manager
      .getRepository(ExecutionStepAttemptEntity)
      .findOne({
        where: { attemptId },
        lock: { mode: 'pessimistic_write' },
      });
    if (!attempt) throw new NotFoundException('attempt_not_found');
    const step = await manager.getRepository(ExecutionStepEntity).findOne({
      where: { stepId: attempt.stepId },
      lock: { mode: 'pessimistic_write' },
    });
    if (
      !step ||
      attempt.claimedBy !== workerId ||
      step.currentAttemptId !== attempt.attemptId
    ) {
      throw new ConflictException('attempt_not_current');
    }
    return { attempt, step };
  }

  private async hasResourceConflict(
    manager: EntityManager,
    step: ExecutionStepEntity,
  ): Promise<boolean> {
    if (!step.resourceKeys.length) return false;
    const rows = await manager.query(
      `
        SELECT 1
        FROM "execution_steps"
        WHERE "status" = 'running'
          AND "step_id" <> $1
          AND "resource_keys" && $2::text[]
        LIMIT 1
      `,
      [step.stepId, step.resourceKeys],
    );
    return rows.length > 0;
  }

  private assertLeaseDuration(leaseDurationMs: number): void {
    if (
      !Number.isInteger(leaseDurationMs) ||
      leaseDurationMs < MIN_LEASE_MS ||
      leaseDurationMs > MAX_LEASE_MS
    ) {
      throw new BadRequestException('invalid_lease_duration');
    }
  }

  private async grantLockedAttempt(
    manager: EntityManager,
    step: ExecutionStepEntity,
    input: Pick<GrantExecutionStepAttemptInput, 'workerId' | 'leaseDurationMs'>,
  ): Promise<ExecutionStepAttemptEntity> {
    const now = new Date();
    this.assertStepClaimable(step, now);
    const executionRepo = manager.getRepository(ExecutionEntity);
    const execution = await executionRepo.findOne({
      where: { executionId: step.executionId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!execution) throw new NotFoundException('execution_not_found');
    if (
      ![ExecutionStatus.QUEUED, ExecutionStatus.RUNNING].includes(
        execution.status,
      )
    ) {
      throw new ConflictException('execution_not_active');
    }
    if (execution.cancellationRequestedAt) {
      throw new ConflictException('execution_cancellation_requested');
    }
    this.assertOperationBudgetReserved(execution, step);
    await this.lockResourceKeys(manager, step.resourceKeys);
    if (await this.hasResourceConflict(manager, step)) {
      throw new ConflictException('resource_conflict');
    }

    assertStepTransition(step.status, ExecutionStepStatus.RUNNING);
    const attemptRepo = manager.getRepository(ExecutionStepAttemptEntity);
    const requestedLeaseExpiry = new Date(
      now.getTime() + input.leaseDurationMs,
    );
    const attempt = attemptRepo.create({
      attemptId: randomUUID(),
      executionId: step.executionId,
      stepId: step.stepId,
      operationId: step.operationId,
      schemaVersion: 'step-attempt/1',
      claimedBy: input.workerId,
      status: ExecutionStepAttemptStatus.LEASED,
      leaseGrantedAt: now,
      leaseExpiresAt:
        step.deadline && step.deadline < requestedLeaseExpiry
          ? step.deadline
          : requestedLeaseExpiry,
      heartbeatAt: null,
      startedAt: null,
      finishedAt: null,
      finishReason: null,
      resultReceiptId: null,
    });
    await attemptRepo.save(attempt);
    const operationRepo = manager.getRepository(ExecutionOperationEntity);
    const operation = this.requireDispatchableOperation(
      await operationRepo.findOne({
        where: { operationId: step.operationId },
        lock: { mode: 'pessimistic_write' },
      }),
      step.stepId,
    );
    operation.status = ExecutionOperationStatus.DISPATCHED;
    operation.currentAttemptId = attempt.attemptId;
    operation.finishedAt = null;
    operation.error = null;
    await operationRepo.save(operation);
    step.status = ExecutionStepStatus.RUNNING;
    step.currentAttemptId = attempt.attemptId;
    step.version += 1;
    await manager.getRepository(ExecutionStepEntity).save(step);
    if (execution.status === ExecutionStatus.QUEUED) {
      execution.status = ExecutionStatus.RUNNING;
    }
    await this.appendOperationStarted(
      manager,
      execution,
      step,
      attempt,
      operation,
    );
    await executionRepo.save(execution);
    return attempt;
  }

  private assertStepClaimable(step: ExecutionStepEntity, now: Date): void {
    if (step.status !== ExecutionStepStatus.READY) {
      throw new ConflictException('step_not_ready');
    }
    if (step.availableAt > now || (step.deadline && step.deadline <= now)) {
      throw new ConflictException('step_not_available');
    }
  }

  private assertOperationBudgetReserved(
    execution: ExecutionEntity,
    step: ExecutionStepEntity,
  ): void {
    if (
      step.stepKind === ExecutionStepKind.INFERENCE &&
      isAgentLoopTaskType(execution.taskType) &&
      !['context-input-map', 'context-input-reduce'].includes(
        readString(step.work?.taskType),
      ) &&
      !step.budgetReservationId
    ) {
      throw new ConflictException('operation_budget_not_reserved');
    }
  }

  private requireDispatchableOperation(
    operation: ExecutionOperationEntity | null,
    stepId: string,
  ): ExecutionOperationEntity {
    if (operation?.stepId !== stepId) {
      throw new ConflictException('operation_not_found');
    }
    if (
      ![
        ExecutionOperationStatus.PLANNED,
        ExecutionOperationStatus.PREPARED,
      ].includes(operation.status)
    ) {
      throw new ConflictException('operation_not_dispatchable');
    }
    return operation;
  }

  private async appendOperationStarted(
    manager: EntityManager,
    execution: ExecutionEntity,
    step: ExecutionStepEntity,
    attempt: ExecutionStepAttemptEntity,
    operation: ExecutionOperationEntity,
  ): Promise<void> {
    const eventRoot = await this.lockEventRoot(manager, execution);
    const eventRepo = manager.getRepository(ExecutionEventEntity);
    const rows = await eventRepo.find({
      where: { rootExecutionId: execution.rootExecutionId },
      order: { sequence: 'ASC' },
    });
    const work = (step.work ?? {}) as Record<string, unknown>;
    const plan = work.toolPlan as Record<string, unknown> | undefined;
    const operationKind =
      operation.operationKind ?? operationKindForStep(step.stepKind);
    const projected = projectExecutionProgress(
      rows.map((row) => row.envelope as unknown as ProgressEvent),
    );
    const budgetPayload = this.operationBudgetStartPayload(
      execution,
      step,
      operation,
      operationKind,
      projected.ledger,
      work,
    );
    const event = await appendBackendExecutionEvent(
      manager,
      eventRoot,
      nextBackendProducerSequence(rows),
      {
        eventType: 'operation.started',
        payloadSchema: 'operation.started/1',
        payload: {
          operationKind,
          status: 'dispatched',
          name: readString(work.taskType, operationKind),
          ...budgetPayload,
        },
        actor: { type: 'system' },
        executionId: execution.executionId,
        turnId: execution.turnId,
        stepId: step.stepId,
        operationId: operation.operationId,
        toolCallId:
          typeof plan?.toolCallId === 'string' ? plan.toolCallId : null,
        attemptId: attempt.attemptId,
        causedByEventId: operation.causedByEventId,
        artifactRefs: [],
      },
    );
    this.contractValidator?.assertEvent(event.envelope);
    this.applyProgressProjection(execution, [...rows, event]);
    execution.lastSequence = event.sequence;
    execution.lastEventId = event.eventId;
    if (eventRoot.executionId !== execution.executionId) {
      eventRoot.lastSequence = event.sequence;
      eventRoot.lastEventId = event.eventId;
      await manager.getRepository(ExecutionEntity).save(eventRoot);
    }
  }

  private operationBudgetStartPayload(
    execution: ExecutionEntity,
    step: ExecutionStepEntity,
    operation: ExecutionOperationEntity,
    operationKind: ExecutionOperationKind,
    ledger: ReturnType<typeof projectExecutionProgress>['ledger'],
    work: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!step.budgetReservationId) return {};
    const reservation =
      ledger.operationBudget?.reservations[operation.operationId];
    if (
      reservation?.reservationId !== step.budgetReservationId ||
      reservation.status !== 'reserved' ||
      reservation.operationKind !== operationKind
    ) {
      throw new ConflictException('operation_budget_not_reserved');
    }
    const grant = ledger.operationBudget?.grants[reservation.grantId];
    if (!grant) throw new ConflictException('operation_budget_grant_not_found');
    const guard = ledger.loopGuards?.[reservation.grantId]?.exactToolRepeat;
    const isNormalInference =
      operationKind === ExecutionOperationKind.INFERENCE &&
      reservation.bucket === 'normal';
    const maxRounds = Math.max(
      reservation.round,
      grant.effectivePolicy.normal +
        grant.effectivePolicy.repair +
        grant.effectivePolicy.closing,
    );
    return {
      loopId: grant.loopId,
      agentName: readString(
        work.agentName,
        execution.taskType === 'agent-chat' ? 'agent' : 'assistant',
      ),
      loopKind: execution.parentExecutionId
        ? 'synchronous_subagent'
        : 'top_level',
      round: reservation.round,
      maxRounds,
      phase: reservation.phase,
      budgetGrantId: reservation.grantId,
      budgetReservationId: reservation.reservationId,
      budgetBucket: reservation.bucket,
      ...this.operationBudgetStartOptionalFields(
        reservation,
        grant,
        guard,
        isNormalInference,
      ),
    };
  }

  private operationBudgetStartOptionalFields(
    reservation: NonNullable<
      NonNullable<
        ReturnType<typeof projectExecutionProgress>['ledger']['operationBudget']
      >['reservations'][string]
    >,
    grant: NonNullable<
      NonNullable<
        ReturnType<typeof projectExecutionProgress>['ledger']['operationBudget']
      >['grants'][string]
    >,
    guard:
      | NonNullable<
          NonNullable<
            ReturnType<typeof projectExecutionProgress>['ledger']['loopGuards']
          >[string]
        >['exactToolRepeat']
      | undefined,
    isNormalInference: boolean,
  ): Record<string, unknown> {
    return {
      ...(isNormalInference &&
      grant.usage.normal.softLimitWarningPending === true
        ? { budgetSoftLimitWarningApplied: true }
        : {}),
      ...(reservation.operationFingerprint
        ? {
            operationFingerprint: reservation.operationFingerprint,
            operationFingerprintVersion:
              reservation.operationFingerprintVersion,
          }
        : {}),
      ...(reservation.toolBatchSize !== undefined
        ? {
            toolBatchSize: reservation.toolBatchSize,
            toolBatchIndex: reservation.toolBatchIndex,
          }
        : {}),
      ...(isNormalInference && guard?.warningPending === true
        ? { loopGuardWarningApplied: true }
        : {}),
      ...(isNormalInference && guard?.blockResultPending === true
        ? { loopGuardBlockResultApplied: true }
        : {}),
    };
  }

  private operationFinishedInferenceFields(
    isInference: boolean,
    outcome: Record<string, unknown> | undefined,
    stepResult: Record<string, unknown>,
  ) {
    if (!isInference) return {};
    return {
      outcome: canonicalInferenceOutcome(outcome?.kind),
      ...inferenceResultMetadata(stepResult),
      ...(typeof outcome?.reason === 'string'
        ? { reason: outcome.reason }
        : {}),
    };
  }

  private async appendOperationFinished(
    manager: EntityManager,
    execution: ExecutionEntity,
    step: ExecutionStepEntity,
    attempt: ExecutionStepAttemptEntity,
    operation: ExecutionOperationEntity,
    {
      toolResult,
      stepResult,
      error,
    }: {
      toolResult: ToolResultContract | null;
      stepResult: Record<string, unknown>;
      error: Record<string, unknown> | null;
    },
  ): Promise<void> {
    const eventRoot = await this.lockEventRoot(manager, execution);
    const eventRepo = manager.getRepository(ExecutionEventEntity);
    const rows = await eventRepo.find({
      where: { rootExecutionId: execution.rootExecutionId },
      order: { sequence: 'ASC' },
    });
    const started = rows.find(
      (row) =>
        row.eventType === 'operation.started' &&
        row.operationId === operation.operationId &&
        row.attemptId === attempt.attemptId,
    );
    if (!started) throw new ConflictException('operation_start_not_found');
    const operationKind =
      operation.operationKind ?? operationKindForStep(step.stepKind);
    const output = stepResult.output as Record<string, unknown> | undefined;
    const outcome = output?.outcome as Record<string, unknown> | undefined;
    const toolPlan = step.work?.toolPlan as Record<string, unknown> | undefined;
    const toolSummary =
      toolResult?.status === 'succeeded'
        ? `${readString(toolPlan?.toolName, 'Tool')} completed`.slice(0, 200)
        : null;
    const eventStatus =
      operation.status === ExecutionOperationStatus.NOT_EXECUTED
        ? ExecutionOperationStatus.FAILED
        : operation.status;
    const event = await appendBackendExecutionEvent(
      manager,
      eventRoot,
      nextBackendProducerSequence(rows),
      {
        eventType: 'operation.finished',
        payloadSchema: 'operation.finished/1',
        payload: {
          operationKind,
          status: eventStatus,
          ...this.operationFinishedInferenceFields(
            operationKind === ExecutionOperationKind.INFERENCE,
            outcome,
            stepResult,
          ),
          ...(toolSummary
            ? {
                resultSummary: toolSummary,
                resultSummaryKind: 'leaf_tool',
              }
            : {}),
          result: toolResult ?? output ?? null,
          error,
        },
        actor: { type: 'system' },
        executionId: execution.executionId,
        turnId: execution.turnId,
        stepId: step.stepId,
        operationId: operation.operationId,
        toolCallId: toolResult?.toolCallId ?? null,
        attemptId: attempt.attemptId,
        causedByEventId: started.eventId,
        artifactRefs: step.outputArtifactRefs.map((ref) => ref.artifactId),
      },
    );
    this.contractValidator?.assertEvent(event.envelope);
    this.applyProgressProjection(execution, [...rows, event]);
    execution.lastSequence = event.sequence;
    execution.lastEventId = event.eventId;
    if (eventRoot.executionId !== execution.executionId) {
      eventRoot.lastSequence = event.sequence;
      eventRoot.lastEventId = event.eventId;
      await manager.getRepository(ExecutionEntity).save(eventRoot);
    }
  }

  private async lockEventRoot(
    manager: EntityManager,
    execution: ExecutionEntity,
  ): Promise<ExecutionEntity> {
    if (execution.rootExecutionId === execution.executionId) return execution;
    const root = await manager.getRepository(ExecutionEntity).findOne({
      where: {
        executionId: execution.rootExecutionId,
        rootExecutionId: execution.rootExecutionId,
      },
      lock: { mode: 'pessimistic_write' },
    });
    if (!root) throw new NotFoundException('root_execution_not_found');
    return root;
  }

  private applyProgressProjection(
    execution: ExecutionEntity,
    rows: ExecutionEventEntity[],
  ): void {
    const progress = projectExecutionProgress(
      rows.map((row) => row.envelope as unknown as ProgressEvent),
    );
    execution.progressPolicy = progress.policy;
    execution.progressLedger = progress.ledger;
  }

  private isTerminalExecution(status: ExecutionStatus): boolean {
    return [
      ExecutionStatus.COMPLETED,
      ExecutionStatus.FAILED,
      ExecutionStatus.CANCELLED,
    ].includes(status);
  }

  private async lockResourceKeys(
    manager: EntityManager,
    resourceKeys: string[],
  ): Promise<void> {
    await forEachSequential(
      [...new Set(resourceKeys)].sort(compareStrings),
      async (resourceKey) => {
        await manager.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [resourceKey],
        );
      },
    );
  }
}
