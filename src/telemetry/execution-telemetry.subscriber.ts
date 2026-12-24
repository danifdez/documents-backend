import {
  EntitySubscriberInterface,
  EventSubscriber,
  InsertEvent,
  TransactionCommitEvent,
  TransactionRollbackEvent,
  TransactionStartEvent,
} from 'typeorm';
import { EXECUTION_UUID_PATTERN } from '../execution/execution.constants';
import { ExecutionEntity } from '../execution/execution.entity';
import { ExecutionEventEntity } from '../execution/execution-event.entity';
import { ExecutionStepEntity } from '../execution/execution-step.entity';
import {
  ExecutionEventSnapshot,
  executionEventMetadata,
} from './execution-lifecycle';
import {
  isTelemetryEnabled,
  recordExecutionEvent,
  safeTraceContext,
} from './telemetry';

const framesKey = 'documents.telemetry.events';
type Frames = ExecutionEventSnapshot[][];

type ExecutionEventSubscriber = EntitySubscriberInterface<ExecutionEventEntity>;

@EventSubscriber()
export class ExecutionTelemetrySubscriber implements ExecutionEventSubscriber {
  listenTo() {
    return ExecutionEventEntity;
  }

  afterTransactionStart(event: TransactionStartEvent): void {
    if (!isTelemetryEnabled()) return;
    const frames: Frames = (event.queryRunner.data[framesKey] ??= []);
    frames.push([]);
  }

  async afterInsert(event: InsertEvent<ExecutionEventEntity>): Promise<void> {
    if (!isTelemetryEnabled() || !event.entity) return;
    // Observer failure must never roll back a product transaction.
    try {
      const row = event.entity;
      const execution = await event.manager
        .getRepository(ExecutionEntity)
        .findOne({
          where: { executionId: row.executionId },
          select: {
            executionId: true,
            traceContext: true,
            createdAt: true,
            parentExecutionId: true,
            taskType: true,
          },
        });
      if (!execution) return;
      const startedAt = await this.findStartedAt(
        event,
        row,
        execution.createdAt,
      );
      const stepId = row.envelope.stepId;
      const step =
        typeof stepId === 'string' &&
        EXECUTION_UUID_PATTERN.test(stepId) &&
        (row.eventType === 'operation.started' ||
          row.eventType === 'operation.finished')
          ? await event.manager.getRepository(ExecutionStepEntity).findOne({
              where: { stepId, executionId: row.executionId },
              select: { work: true },
            })
          : null;
      const metadata = executionEventMetadata({
        envelope: row.envelope,
        traceContext: null,
        startedAt,
        stepWork: step?.work,
      });
      if (!metadata) return;
      this.applyExecutionAttributes(metadata, execution);
      const snapshot: ExecutionEventSnapshot = {
        metadata,
        traceContext: safeTraceContext(execution.traceContext),
      };
      this.enqueueSnapshot(event, snapshot);
    } catch {
      /* telemetry is best effort; the canonical event remains in PostgreSQL */
    }
  }

  private applyExecutionAttributes(
    metadata: NonNullable<ReturnType<typeof executionEventMetadata>>,
    execution: ExecutionEntity,
  ): void {
    if (
      typeof execution.taskType === 'string' &&
      /^[a-z][a-z0-9._-]{0,79}$/.test(execution.taskType)
    ) {
      metadata.attributes['execution.task.type'] = execution.taskType;
    }
    if (
      typeof execution.parentExecutionId === 'string' &&
      EXECUTION_UUID_PATTERN.test(execution.parentExecutionId)
    ) {
      metadata.attributes['execution.parentExecutionId'] =
        execution.parentExecutionId;
    }
  }

  private enqueueSnapshot(
    event: InsertEvent<ExecutionEventEntity>,
    snapshot: ExecutionEventSnapshot,
  ): void {
    if (event.queryRunner.isTransactionActive) {
      const frames: Frames = (event.queryRunner.data[framesKey] ??= [[]]);
      if (!frames.length) frames.push([]);
      frames.at(-1).push(snapshot);
    } else {
      this.publish([snapshot]);
    }
  }

  private async findStartedAt(
    event: InsertEvent<ExecutionEventEntity>,
    row: ExecutionEventEntity,
    executionCreatedAt: Date,
  ): Promise<Date | undefined> {
    if (row.eventType === 'execution.state_changed') return executionCreatedAt;
    if (row.eventType !== 'operation.finished' || !row.causedByEventId) return;
    const start = await event.manager
      .getRepository(ExecutionEventEntity)
      .findOne({
        where: { eventId: row.causedByEventId },
        select: {
          eventType: true,
          attemptId: true,
          operationId: true,
          occurredAt: true,
        },
      });
    if (
      start?.eventType === 'operation.started' &&
      start.attemptId === row.attemptId &&
      start.operationId === row.operationId
    ) {
      return start.occurredAt;
    }
  }

  afterTransactionCommit(event: TransactionCommitEvent): void {
    const frames: Frames | undefined = event.queryRunner.data[framesKey];
    if (!frames?.length) return;
    const committed = frames.pop()!;
    if (event.queryRunner.isTransactionActive) {
      if (!frames.length) frames.push([]);
      frames.at(-1).push(...committed);
    } else {
      delete event.queryRunner.data[framesKey];
      this.publish([...frames.flat(), ...committed]);
    }
  }

  afterTransactionRollback(event: TransactionRollbackEvent): void {
    const frames: Frames | undefined = event.queryRunner.data[framesKey];
    frames?.pop();
    if (!event.queryRunner.isTransactionActive)
      delete event.queryRunner.data[framesKey];
  }

  private publish(events: ExecutionEventSnapshot[]): void {
    for (const event of events) {
      try {
        recordExecutionEvent(event);
      } catch {
        /* never affect result delivery */
      }
    }
  }
}
