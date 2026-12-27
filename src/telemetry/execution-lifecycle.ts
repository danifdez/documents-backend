import { readString } from '../utils/read-string';
import type { Attributes } from '@opentelemetry/api';
import { EXECUTION_EVENT_PAYLOADS } from '../execution/execution.constants';
import { ExecutionStatus } from '../execution/execution-status.enum';
import { ExecutionOperationStatus } from '../execution/execution-operation-status.enum';
import { ExecutionOperationKind } from '../execution/execution-operation-kind.enum';

export interface CommittedExecutionEvent {
  envelope: Record<string, unknown>;
  traceContext: unknown;
  startedAt?: Date;
  stepWork?: Record<string, unknown>;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stepTypePattern = /^[a-z][a-z0-9._-]{0,79}$/;
const stepNamePattern = /^[A-Za-z][A-Za-z0-9 ._-]{0,79}$/;
const states = new Set<string>([
  ...Object.values(ExecutionStatus),
  ...Object.values(ExecutionOperationStatus),
]);
const eventSpanNames: Record<string, string> = {
  'execution.created': 'Execution created',
  'execution.state_changed': 'Execution state changed',
  'operation.started': 'Dispatch step',
  'operation.finished': 'Step lifecycle',
  'message.recorded': 'Message recorded',
  'source.observed': 'Source observed',
  'source.withdrawn': 'Source withdrawn',
  'artifact.withdrawn': 'Artifact withdrawn',
  'artifact.expired': 'Artifact expired',
  'progress.reported': 'Progress reported',
  'confirmation.requested': 'Confirmation requested',
  'confirmation.decided': 'Confirmation decided',
};

// This is a stateless projection of the existing event contract, not another
// execution tracker. Never export the event envelope or any free-text field.
export function executionEventMetadata(event: CommittedExecutionEvent): {
  name: string;
  attributes: Attributes;
  occurredAt: Date;
  startedAt: Date;
  failed: boolean;
  rootCompleted: boolean;
} | null {
  const data = event.envelope;
  const type = readString(data.eventType);
  if (!Object.hasOwn(EXECUTION_EVENT_PAYLOADS, type)) return null;
  const occurredAt = new Date(readString(data.occurredAt));
  if (!Number.isFinite(occurredAt.getTime())) return null;
  const payload =
    data.payload && typeof data.payload === 'object'
      ? (data.payload as Record<string, unknown>)
      : {};
  const startedAt = resolveStartedAt(event, occurredAt);
  const attributes = eventAttributes(data, type, payload);
  const terminal =
    type === 'execution.state_changed' &&
    ['completed', 'failed', 'cancelled', 'partial'].includes(
      readString(payload.to),
    );
  return {
    name: terminal
      ? 'Execution lifecycle'
      : resolveSpanName(type, attributes, event),
    rootCompleted:
      terminal &&
      !!attributes['execution.executionId'] &&
      attributes['execution.executionId'] ===
        attributes['execution.rootExecutionId'],
    attributes,
    occurredAt,
    startedAt,
    failed: payload.to === 'failed' || payload.status === 'failed',
  };
}

function resolveStartedAt(
  event: CommittedExecutionEvent,
  occurredAt: Date,
): Date {
  return event.startedAt &&
    Number.isFinite(event.startedAt.getTime()) &&
    event.startedAt <= occurredAt
    ? event.startedAt
    : occurredAt;
}

function resolveSpanName(
  type: string,
  attributes: Attributes,
  event: CommittedExecutionEvent,
): string {
  let name = eventSpanNames[type] ?? type;
  if (type === 'operation.started' || type === 'operation.finished') {
    const taskType = readString(event.stepWork?.taskType);
    const spanName = readString(event.stepWork?.spanName);
    if (stepTypePattern.test(taskType)) {
      attributes['execution.step.task_type'] = taskType;
    }
    const stepName = stepNamePattern.test(spanName)
      ? spanName
      : attributes['execution.step.task_type'];
    if (stepName) name = `${name} · ${stepName}`;
  }
  return name;
}

function copyUuidAttributes(
  source: Record<string, unknown>,
  attributes: Attributes,
): void {
  for (const key of [
    'eventId',
    'rootExecutionId',
    'executionId',
    'stepId',
    'operationId',
    'attemptId',
    'causedByEventId',
  ]) {
    const value = source[key];
    if (typeof value === 'string' && uuid.test(value))
      attributes['execution.' + key] = value;
  }
}

function copyStateAttributes(
  payload: Record<string, unknown>,
  attributes: Attributes,
): void {
  for (const key of ['from', 'to', 'status', 'initialStatus']) {
    const value = payload[key];
    if (typeof value === 'string' && states.has(value))
      attributes['execution.' + key] = value;
  }
}

function eventAttributes(
  data: Record<string, unknown>,
  type: string,
  payload: Record<string, unknown>,
): Attributes {
  const attributes: Attributes = { 'execution.event.type': type };
  copyUuidAttributes(data, attributes);
  if (Number.isSafeInteger(data.sequence) && Number(data.sequence) >= 0)
    attributes['execution.sequence'] = Number(data.sequence);
  copyStateAttributes(payload, attributes);
  if (
    Object.values(ExecutionOperationKind).includes(
      payload.operationKind as ExecutionOperationKind,
    )
  )
    attributes['execution.operationKind'] = payload.operationKind as string;
  const error =
    payload.error && typeof payload.error === 'object'
      ? (payload.error as Record<string, unknown>)
      : {};
  if (typeof error.retryable === 'boolean')
    attributes['execution.retryable'] = error.retryable;
  return attributes;
}

export interface ExecutionEventSnapshot {
  metadata: NonNullable<ReturnType<typeof executionEventMetadata>>;
  traceContext: unknown;
}
