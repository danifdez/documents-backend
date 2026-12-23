import { readString } from '../utils/read-string';
import { ExecutionOperationStatus } from '../execution/execution-operation-status.enum';
import { ExecutionStatus } from '../execution/execution-status.enum';
import { ExecutionStepKind } from '../execution/execution-step-kind.enum';
import { ExecutionStepStatus } from '../execution/execution-step-status.enum';
import { COORDINATION_PENDING_PHASE } from '../execution/execution.constants';

export type TerminalCandidateBlocker =
  | 'execution_not_pending'
  | 'cancellation_requested'
  | 'no_steps'
  | 'active_steps'
  | 'pending_continuation'
  | 'pending_repair'
  | 'pending_confirmation'
  | 'unmaterialized_tool_plan'
  | 'active_child'
  | 'unresolved_operation'
  | 'missing_result';

export interface TerminalCandidateSnapshot {
  status: ExecutionStatus;
  phase: string | null;
  cancellationRequested: boolean;
  result: unknown;
  steps: Array<{
    stepId: string;
    stepKind: ExecutionStepKind;
    status: ExecutionStepStatus;
    result: unknown;
    continuationProcessed: boolean;
    continuationStepId: string | null;
    terminalCandidatePrepared: boolean;
  }>;
  operationStatuses: ExecutionOperationStatus[];
  pendingConfirmations: number;
  unmaterializedToolPlans: number;
  activeChildren: number;
}

export type TerminalCandidateDecision =
  | { kind: 'blocked'; blockers: TerminalCandidateBlocker[] }
  | {
      kind: 'ready';
      completionKind: 'full' | 'partial';
      completionReason: string;
      evidenceStepIds: string[];
    };

const ACTIVE_STEP_STATUSES = new Set<ExecutionStepStatus>([
  ExecutionStepStatus.BLOCKED,
  ExecutionStepStatus.READY,
  ExecutionStepStatus.RUNNING,
  ExecutionStepStatus.RESULT_RECEIVED,
]);

const UNRESOLVED_OPERATION_STATUSES = new Set<ExecutionOperationStatus>([
  ExecutionOperationStatus.PLANNED,
  ExecutionOperationStatus.PREPARED,
  ExecutionOperationStatus.DISPATCHED,
  ExecutionOperationStatus.UNKNOWN,
]);

function outcomeKind(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const outcome = (value as Record<string, unknown>).outcome;
  return outcome && typeof outcome === 'object'
    ? readString((outcome as Record<string, unknown>).kind) || null
    : null;
}

function executionIsPending(snapshot: TerminalCandidateSnapshot): boolean {
  return (
    snapshot.status === ExecutionStatus.RUNNING &&
    snapshot.phase === COORDINATION_PENDING_PHASE
  );
}

function hasActiveSteps(steps: TerminalCandidateSnapshot['steps']): boolean {
  return steps.some((step) => ACTIVE_STEP_STATUSES.has(step.status));
}

function hasPendingContinuation(
  steps: TerminalCandidateSnapshot['steps'],
): boolean {
  return steps.some(
    (step) =>
      step.stepKind === ExecutionStepKind.INFERENCE &&
      step.status === ExecutionStepStatus.COMPLETED &&
      outcomeKind(step.result) === 'tool_requests' &&
      (!step.continuationProcessed ||
        (!step.continuationStepId && !step.terminalCandidatePrepared)),
  );
}

function hasPendingRepair(steps: TerminalCandidateSnapshot['steps']): boolean {
  return steps.some(
    (step) =>
      step.stepKind === ExecutionStepKind.INFERENCE &&
      step.status === ExecutionStepStatus.COMPLETED &&
      outcomeKind(step.result) === 'invalid' &&
      !step.terminalCandidatePrepared,
  );
}

function hasUnresolvedOperation(
  statuses: TerminalCandidateSnapshot['operationStatuses'],
): boolean {
  return statuses.some((status) =>
    UNRESOLVED_OPERATION_STATUSES.has(status),
  );
}

function hasResult(snapshot: TerminalCandidateSnapshot): boolean {
  return snapshot.result !== null && snapshot.result !== undefined;
}

function pushBlockerWhen(
  blockers: TerminalCandidateBlocker[],
  condition: unknown,
  blocker: TerminalCandidateBlocker,
): void {
  if (condition) blockers.push(blocker);
}

function terminalCandidateBlockers(
  snapshot: TerminalCandidateSnapshot,
): TerminalCandidateBlocker[] {
  const blockers: TerminalCandidateBlocker[] = [];
  pushBlockerWhen(
    blockers,
    !executionIsPending(snapshot),
    'execution_not_pending',
  );
  pushBlockerWhen(
    blockers,
    snapshot.cancellationRequested,
    'cancellation_requested',
  );
  pushBlockerWhen(blockers, !snapshot.steps.length, 'no_steps');
  pushBlockerWhen(blockers, hasActiveSteps(snapshot.steps), 'active_steps');
  pushBlockerWhen(
    blockers,
    hasPendingContinuation(snapshot.steps),
    'pending_continuation',
  );
  pushBlockerWhen(blockers, hasPendingRepair(snapshot.steps), 'pending_repair');
  pushBlockerWhen(
    blockers,
    snapshot.pendingConfirmations > 0,
    'pending_confirmation',
  );
  pushBlockerWhen(
    blockers,
    snapshot.unmaterializedToolPlans > 0,
    'unmaterialized_tool_plan',
  );
  pushBlockerWhen(blockers, snapshot.activeChildren > 0, 'active_child');
  pushBlockerWhen(
    blockers,
    hasUnresolvedOperation(snapshot.operationStatuses),
    'unresolved_operation',
  );
  pushBlockerWhen(blockers, !hasResult(snapshot), 'missing_result');
  return blockers;
}

export function selectTerminalCandidate(
  snapshot: TerminalCandidateSnapshot,
): TerminalCandidateDecision {
  const blockers = terminalCandidateBlockers(snapshot);
  if (blockers.length) return { kind: 'blocked', blockers };

  const result =
    typeof snapshot.result === 'object'
      ? (snapshot.result as Record<string, unknown>)
      : null;
  const reason = readString(result?.completionReason);
  return {
    kind: 'ready',
    completionKind: result?.completionKind === 'partial' ? 'partial' : 'full',
    completionReason: reason.trim() ? reason : 'goal_satisfied',
    evidenceStepIds: snapshot.steps
      .filter((step) => step.status === ExecutionStepStatus.COMPLETED)
      .map((step) => step.stepId),
  };
}
