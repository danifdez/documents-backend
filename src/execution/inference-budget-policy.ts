import { readString } from '../utils/read-string';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { ExecutionEntity } from './execution.entity';
import {
  AGENT_LOOP_TASK_TYPES,
  EXECUTION_UUID_PATTERN,
} from './execution.constants';
import type {
  OperationBudgetBucket,
  OperationBudgetGrant,
  OperationBudgetProjection,
  OperationBudgetReservation,
  ExactToolRepeatGuardState,
} from './execution-progress';
import type {
  OperationBudgetReservationRequest,
  ProgressGrantRequest,
} from './execution.types';

const CHAT_TASK_TYPES = new Set<string>(AGENT_LOOP_TASK_TYPES);
const EXCLUDED_CHAT_INFERENCE_PHASES = new Set([
  'memory_extraction',
  'structured_output_repair',
]);
const INFERENCE_BUCKET_BY_PHASE: Record<string, OperationBudgetBucket> = {
  direct_response: 'normal',
  agent_loop: 'normal',
  output_repair: 'repair',
  forced_finalization: 'closing',
};
const TOOL_BUDGET_PHASES = new Set(['agent_loop', 'output_repair']);

export type OperationBudgetLimits = {
  normal: number;
  normalInferenceSoftLimit: number;
  repair: number;
  closing: number;
  maxTokensPerInference: number;
  toolCalls: number;
  toolCallSoftLimit: number;
  exactToolRepeatWarning: boolean;
  exactToolRepeatBlockAfterWarning: boolean;
  exactToolRepeatTerminateAfterBlock: boolean;
};

type OperationFingerprintVersion = 'canonical_tool_input_v1';

export type GovernedBudgetStart = {
  operationId: string;
  operationKind: 'inference' | 'tool_call';
  toolCallId?: string;
  grantId: string;
  reservationId: string;
  bucket: string;
  loopId: string;
  phase: string;
  round: number;
  name: string;
  budgetSoftLimitWarningApplied: boolean;
  operationFingerprint?: string;
  operationFingerprintVersion?: OperationFingerprintVersion;
  toolBatchSize?: number;
  toolBatchIndex?: number;
  loopGuardWarningApplied: boolean;
  loopGuardBlockResultApplied: boolean;
};

export function validateProgressGrantRequest(
  rootExecutionId: string,
  request: ProgressGrantRequest,
): void {
  for (const [name, value] of Object.entries({
    rootExecutionId,
    executionId: request?.executionId,
    turnId: request?.turnId,
    loopId: request?.loopId,
  })) {
    if (!EXECUTION_UUID_PATTERN.test(String(value ?? ''))) {
      throw new BadRequestException(`${name} must be a UUID`);
    }
  }
  if (request?.loopKind !== 'top_level') {
    throw new BadRequestException('Only top-level loops receive a grant');
  }
  const policy = request?.requestedPolicy;
  if (
    !policy ||
    !Number.isInteger(policy.normal) ||
    policy.normal < 1 ||
    !Number.isInteger(policy.normalInferenceSoftLimit) ||
    policy.normalInferenceSoftLimit < 0 ||
    !Number.isInteger(policy.repair) ||
    policy.repair < 0 ||
    !Number.isInteger(policy.closing) ||
    policy.closing < 0 ||
    policy.closing > 1 ||
    !Number.isInteger(policy.maxTokensPerInference) ||
    policy.maxTokensPerInference < 1 ||
    !Number.isInteger(policy.toolCalls) ||
    policy.toolCalls < 0 ||
    !Number.isInteger(policy.toolCallSoftLimit) ||
    policy.toolCallSoftLimit < 0 ||
    (policy.exactToolRepeatWarning !== undefined &&
      typeof policy.exactToolRepeatWarning !== 'boolean') ||
    (policy.exactToolRepeatBlockAfterWarning !== undefined &&
      typeof policy.exactToolRepeatBlockAfterWarning !== 'boolean') ||
    (policy.exactToolRepeatTerminateAfterBlock !== undefined &&
      typeof policy.exactToolRepeatTerminateAfterBlock !== 'boolean') ||
    !String(request.agentName ?? '').trim()
  ) {
    throw new BadRequestException('Invalid progress grant request');
  }
}

export function validateReservationRequest(
  rootExecutionId: string,
  request: OperationBudgetReservationRequest,
): void {
  assertReservationIdentifiers(rootExecutionId, request);
  assertReservationShape(request);
  assertToolCallId(request);
  assertInferenceExcludesToolIdentity(request);
  const hasFingerprint = request.operationFingerprint !== undefined;
  const hasFingerprintVersion =
    request.operationFingerprintVersion !== undefined;
  const hasBatchSize = request.toolBatchSize !== undefined;
  const hasBatchIndex = request.toolBatchIndex !== undefined;
  assertFingerprintIdentity(request, hasFingerprint, hasFingerprintVersion);
  assertToolBatchIdentity(request, hasBatchSize, hasBatchIndex);
}

function assertReservationIdentifiers(
  rootExecutionId: string,
  request: OperationBudgetReservationRequest,
): void {
  for (const [name, value] of Object.entries({
    rootExecutionId,
    executionId: request?.executionId,
    loopId: request?.loopId,
    grantId: request?.grantId,
    operationId: request?.operationId,
  })) {
    if (!EXECUTION_UUID_PATTERN.test(String(value ?? ''))) {
      throw new BadRequestException(`${name} must be a UUID`);
    }
  }
}

function assertReservationShape(
  request: OperationBudgetReservationRequest,
): void {
  if (
    !['inference', 'tool_call'].includes(request?.operationKind) ||
    !['normal', 'repair', 'closing', 'tool'].includes(request?.bucket) ||
    !String(request?.phase ?? '').trim() ||
    !String(request?.name ?? '').trim() ||
    !Number.isInteger(request?.round) ||
    request.round < 1
  ) {
    throw new BadRequestException('Invalid operation budget reservation');
  }
}

function assertToolCallId(
  request: OperationBudgetReservationRequest,
): void {
  if (
    request.operationKind === 'tool_call' &&
    !EXECUTION_UUID_PATTERN.test(String(request.toolCallId ?? ''))
  ) {
    throw new BadRequestException('toolCallId must be a UUID');
  }
}

function assertInferenceExcludesToolIdentity(
  request: OperationBudgetReservationRequest,
): void {
  if (
    request.operationKind === 'inference' &&
    (request.toolCallId !== undefined ||
      request.operationFingerprint !== undefined ||
      request.operationFingerprintVersion !== undefined ||
      request.toolBatchSize !== undefined ||
      request.toolBatchIndex !== undefined)
  ) {
    throw new BadRequestException(
      'Tool identity is only valid for tool budget reservations',
    );
  }
}

function assertFingerprintIdentity(
  request: OperationBudgetReservationRequest,
  hasFingerprint: boolean,
  hasFingerprintVersion: boolean,
): void {
  if (
    hasFingerprint !== hasFingerprintVersion ||
    (hasFingerprint &&
      (!/^sha256:[0-9a-f]{64}$/.test(request.operationFingerprint!) ||
        request.operationFingerprintVersion !== 'canonical_tool_input_v1'))
  ) {
    throw new BadRequestException('Invalid tool operation fingerprint');
  }
}

function assertToolBatchIdentity(
  request: OperationBudgetReservationRequest,
  hasBatchSize: boolean,
  hasBatchIndex: boolean,
): void {
  if (
    hasBatchSize !== hasBatchIndex ||
    (hasBatchSize &&
      (request.operationKind !== 'tool_call' ||
        !Number.isInteger(request.toolBatchSize) ||
        request.toolBatchSize! < 1 ||
        !Number.isInteger(request.toolBatchIndex) ||
        request.toolBatchIndex! < 0 ||
        request.toolBatchIndex! >= request.toolBatchSize!))
  ) {
    throw new BadRequestException('Invalid tool batch identity');
  }
}

export function assertGrantScope(
  execution: ExecutionEntity,
  request: ProgressGrantRequest,
): void {
  if (!['queued', 'running'].includes(execution.status)) {
    throw new ConflictException('Execution is not active');
  }
  if (!CHAT_TASK_TYPES.has(execution.taskType)) {
    throw new BadRequestException(
      'Progress grants are only available for chat executions',
    );
  }
  if (
    request.executionId !== execution.executionId ||
    request.loopId !== execution.executionId ||
    request.turnId !== execution.turnId
  ) {
    throw new BadRequestException('Grant identity is outside execution scope');
  }
}

function resolveBoundedSoftLimit(
  effectiveLimit: number,
  readRequestedSoftLimit: () => number,
  readAllowedSoftLimit: () => number,
): number {
  if (
    effectiveLimit <= 1 ||
    readRequestedSoftLimit() === 0 ||
    readAllowedSoftLimit() === 0
  ) {
    return 0;
  }
  return Math.max(
    1,
    Math.min(
      readRequestedSoftLimit(),
      readAllowedSoftLimit(),
      effectiveLimit - 1,
    ),
  );
}

function resolveRepeatProtectionPolicy(
  requested: ProgressGrantRequest['requestedPolicy'],
  limits: OperationBudgetLimits,
) {
  return {
    exactToolRepeatWarning:
      requested.exactToolRepeatWarning === true &&
      limits.exactToolRepeatWarning,
    exactToolRepeatBlockAfterWarning:
      requested.exactToolRepeatWarning === true &&
      requested.exactToolRepeatBlockAfterWarning === true &&
      limits.exactToolRepeatWarning &&
      limits.exactToolRepeatBlockAfterWarning,
    exactToolRepeatTerminateAfterBlock:
      requested.exactToolRepeatWarning === true &&
      requested.exactToolRepeatBlockAfterWarning === true &&
      requested.exactToolRepeatTerminateAfterBlock === true &&
      limits.exactToolRepeatWarning &&
      limits.exactToolRepeatBlockAfterWarning &&
      limits.exactToolRepeatTerminateAfterBlock,
  };
}

export function resolveEffectivePolicy(
  requested: ProgressGrantRequest['requestedPolicy'],
  limits: OperationBudgetLimits,
): ProgressGrantRequest['requestedPolicy'] {
  const normal = Math.min(requested.normal, limits.normal);
  const normalInferenceSoftLimit = resolveBoundedSoftLimit(
    normal,
    () => requested.normalInferenceSoftLimit,
    () => limits.normalInferenceSoftLimit,
  );
  const toolCalls = Math.min(requested.toolCalls, limits.toolCalls);
  const toolCallSoftLimit = resolveBoundedSoftLimit(
    toolCalls,
    () => requested.toolCallSoftLimit,
    () => limits.toolCallSoftLimit,
  );
  return {
    normal,
    normalInferenceSoftLimit,
    repair: Math.min(requested.repair, limits.repair),
    closing: Math.min(requested.closing, limits.closing),
    maxTokensPerInference: Math.min(
      requested.maxTokensPerInference,
      limits.maxTokensPerInference,
    ),
    toolCalls,
    toolCallSoftLimit,
    ...resolveRepeatProtectionPolicy(requested, limits),
  };
}

export function createOperationBudgetGrant(
  execution: ExecutionEntity,
  request: ProgressGrantRequest,
  effectivePolicy: ProgressGrantRequest['requestedPolicy'],
  grantId: string,
  grantedAt: string,
): OperationBudgetGrant {
  return {
    version: '1',
    grantId,
    executionId: execution.executionId,
    turnId: execution.turnId,
    loopId: request.loopId,
    profileId: 'documents_chat_v1',
    policyVersion: '1',
    requestedPolicy: structuredClone(request.requestedPolicy),
    effectivePolicy,
    grantedAt,
  };
}

function withRequestedPolicyDefaults(
  grant: Pick<OperationBudgetGrant, 'requestedPolicy'>,
): OperationBudgetGrant['requestedPolicy'] {
  return {
    ...grant.requestedPolicy,
    normalInferenceSoftLimit:
      grant.requestedPolicy.normalInferenceSoftLimit ?? 0,
    toolCallSoftLimit: grant.requestedPolicy.toolCallSoftLimit ?? 0,
    exactToolRepeatWarning:
      grant.requestedPolicy.exactToolRepeatWarning ?? false,
    exactToolRepeatBlockAfterWarning:
      grant.requestedPolicy.exactToolRepeatBlockAfterWarning ?? false,
    exactToolRepeatTerminateAfterBlock:
      grant.requestedPolicy.exactToolRepeatTerminateAfterBlock ?? false,
  };
}

function withEffectivePolicyDefaults(
  grant: Pick<OperationBudgetGrant, 'effectivePolicy'>,
): OperationBudgetGrant['effectivePolicy'] {
  return {
    ...grant.effectivePolicy,
    normalInferenceSoftLimit:
      grant.effectivePolicy.normalInferenceSoftLimit ?? 0,
    toolCallSoftLimit: grant.effectivePolicy.toolCallSoftLimit ?? 0,
    exactToolRepeatWarning:
      grant.effectivePolicy.exactToolRepeatWarning ?? false,
    exactToolRepeatBlockAfterWarning:
      grant.effectivePolicy.exactToolRepeatBlockAfterWarning ?? false,
    exactToolRepeatTerminateAfterBlock:
      grant.effectivePolicy.exactToolRepeatTerminateAfterBlock ?? false,
  };
}

export function withoutGrantUsage(
  grant: OperationBudgetGrant & { usage?: unknown },
): OperationBudgetGrant {
  const value = {
    ...grant,
    requestedPolicy: withRequestedPolicyDefaults(grant),
    effectivePolicy: withEffectivePolicyDefaults(grant),
  };
  delete value.usage;
  return value;
}

export function assertReservationScope(
  execution: ExecutionEntity,
  request: OperationBudgetReservationRequest,
): void {
  if (!['queued', 'running'].includes(execution.status)) {
    throw new ConflictException('Execution is not active');
  }
  if (
    request.executionId !== execution.executionId ||
    request.loopId !== execution.executionId
  ) {
    throw new BadRequestException(
      'Reservation identity is outside execution scope',
    );
  }
}

export function assertReservationMatches(
  reservation: OperationBudgetReservation,
  request: OperationBudgetReservationRequest,
): void {
  const coreMatches = () =>
    reservation.grantId === request.grantId &&
    reservation.operationId === request.operationId &&
    reservation.operationKind === request.operationKind &&
    reservation.bucket === request.bucket &&
    reservation.toolCallId === request.toolCallId &&
    reservation.phase === request.phase;

  const metadataMatches = () =>
    reservation.round === request.round &&
    reservation.name === request.name &&
    reservation.operationFingerprint === request.operationFingerprint &&
    reservation.operationFingerprintVersion ===
      request.operationFingerprintVersion &&
    reservation.toolBatchSize === request.toolBatchSize &&
    reservation.toolBatchIndex === request.toolBatchIndex;

  if (!coreMatches() || !metadataMatches()) {
    throw new ConflictException(
      'operationId already belongs to another budget reservation',
    );
  }
}

export function assertBucketMatchesOperation(
  operationKind: 'inference' | 'tool_call',
  bucket: OperationBudgetBucket,
  phase: string,
): void {
  const expected =
    operationKind === 'tool_call' ? 'tool' : INFERENCE_BUCKET_BY_PHASE[phase];
  if (
    expected !== bucket ||
    (operationKind === 'tool_call' && !TOOL_BUDGET_PHASES.has(phase))
  ) {
    throw new BadRequestException(
      `Budget bucket ${bucket} cannot be used for ${operationKind} in phase ${phase}`,
    );
  }
}

export function createOperationBudgetReservation(
  request: OperationBudgetReservationRequest,
  granted: boolean,
  reservationId: string,
  decidedAt: string,
  deniedReason?: string,
): OperationBudgetReservation {
  return {
    version: '1',
    reservationId,
    grantId: request.grantId,
    operationId: request.operationId,
    operationKind: request.operationKind,
    bucket: request.bucket,
    ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
    ...(request.operationFingerprint
      ? {
          operationFingerprint: request.operationFingerprint,
          operationFingerprintVersion: request.operationFingerprintVersion,
        }
      : {}),
    ...(request.toolBatchSize !== undefined
      ? {
          toolBatchSize: request.toolBatchSize,
          toolBatchIndex: request.toolBatchIndex,
        }
      : {}),
    phase: request.phase,
    round: request.round,
    name: request.name,
    status: granted ? 'reserved' : 'denied',
    ...(granted
      ? {}
      : {
          reason:
            deniedReason ??
            (request.operationKind === 'tool_call'
              ? 'tool_budget_hard_limit_reached'
              : 'budget_hard_limit_reached'),
        }),
    decidedAt,
  };
}

export function governedBudgetStart(
  execution: ExecutionEntity,
  event: Record<string, unknown>,
): GovernedBudgetStart | null {
  const payload = event.payload as Record<string, unknown> | undefined;
  const operationKind = payload?.operationKind;
  if (
    event.eventType !== 'operation.started' ||
    (operationKind !== 'inference' && operationKind !== 'tool_call')
  ) {
    return null;
  }
  const phase = readString(payload.phase);
  const governed =
    CHAT_TASK_TYPES.has(execution.taskType) &&
    (operationKind === 'tool_call' ||
      !EXCLUDED_CHAT_INFERENCE_PHASES.has(phase));
  if (!governed) return null;
  const identity: GovernedBudgetStart = {
    operationId: readString(event.operationId),
    operationKind,
    ...(event.toolCallId ? { toolCallId: readString(event.toolCallId) } : {}),
    grantId: readString(payload.budgetGrantId),
    reservationId: readString(payload.budgetReservationId),
    bucket: readString(payload.budgetBucket),
    loopId: readString(payload.loopId),
    phase,
    round: Number(payload.round),
    name: readString(payload.name),
    budgetSoftLimitWarningApplied:
      payload.budgetSoftLimitWarningApplied === true,
    ...(payload.operationFingerprint
      ? {
          operationFingerprint: readString(payload.operationFingerprint),
          operationFingerprintVersion:
            payload.operationFingerprintVersion as OperationFingerprintVersion,
        }
      : {}),
    ...(payload.toolBatchSize !== undefined
      ? {
          toolBatchSize: Number(payload.toolBatchSize),
          toolBatchIndex: Number(payload.toolBatchIndex),
        }
      : {}),
    loopGuardWarningApplied: payload.loopGuardWarningApplied === true,
    loopGuardBlockResultApplied: payload.loopGuardBlockResultApplied === true,
  };
  if (
    !EXECUTION_UUID_PATTERN.test(identity.grantId) ||
    !EXECUTION_UUID_PATTERN.test(identity.reservationId) ||
    (operationKind === 'tool_call' &&
      !EXECUTION_UUID_PATTERN.test(identity.toolCallId ?? ''))
  ) {
    throw new ConflictException(
      `Top-level ${operationKind} has no valid budget reservation`,
    );
  }
  return identity;
}

export function assertOperationBudgetProjection(
  identity: GovernedBudgetStart,
  budget: OperationBudgetProjection | undefined,
  exactToolRepeatGuard?: ExactToolRepeatGuardState,
): void {
  const reservation = budget?.reservations[identity.operationId];
  const grant = budget?.grants[identity.grantId];
  if (
    grant?.loopId !== identity.loopId ||
    reservation?.status !== 'reserved' ||
    reservation.grantId !== identity.grantId ||
    reservation.reservationId !== identity.reservationId ||
    reservation.operationKind !== identity.operationKind ||
    reservation.toolCallId !== identity.toolCallId ||
    reservation.bucket !== identity.bucket ||
    reservation.phase !== identity.phase ||
    reservation.round !== identity.round ||
    reservation.name !== identity.name ||
    reservation.operationFingerprint !== identity.operationFingerprint ||
    reservation.operationFingerprintVersion !==
      identity.operationFingerprintVersion ||
    reservation.toolBatchSize !== identity.toolBatchSize ||
    reservation.toolBatchIndex !== identity.toolBatchIndex
  ) {
    throw new ConflictException(
      `Top-level ${identity.operationKind} budget reservation is invalid or consumed`,
    );
  }
  const normalUsage = grant.usage.normal;
  const warningRequired =
    identity.operationKind === 'inference' &&
    identity.bucket === 'normal' &&
    normalUsage.softLimitWarningPending === true;
  if (identity.budgetSoftLimitWarningApplied !== warningRequired) {
    throw new ConflictException(
      'Normal inference soft-limit warning does not match the durable budget state',
    );
  }
  const loopGuardWarningRequired =
    identity.operationKind === 'inference' &&
    identity.bucket === 'normal' &&
    exactToolRepeatGuard?.warningPending === true;
  if (identity.loopGuardWarningApplied !== loopGuardWarningRequired) {
    throw new ConflictException(
      'Loop guard warning does not match the durable progress state',
    );
  }
  const loopGuardBlockResultRequired =
    identity.operationKind === 'inference' &&
    identity.bucket === 'normal' &&
    exactToolRepeatGuard?.blockResultPending === true;
  if (identity.loopGuardBlockResultApplied !== loopGuardBlockResultRequired) {
    throw new ConflictException(
      'Loop guard block result does not match the durable progress state',
    );
  }
}
