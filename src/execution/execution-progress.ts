import { readString } from '../utils/read-string';
export type ProgressCounter = {
  started: number;
  finished: number;
  unfinished: number;
  failed: number;
};

export type ProgressTokenUsage = {
  known: boolean;
  total: number;
  unknownOperations: number;
};

export type OperationBudgetBucket = 'normal' | 'repair' | 'closing' | 'tool';

export type OperationBudgetUsage = {
  granted: number;
  reserved: number;
  consumed: number;
  available: number;
  softLimit?: number;
  softLimitReached?: boolean;
  softLimitReachedAt?: string;
  softLimitTriggeringOperationId?: string;
  softLimitWarningPending?: boolean;
};

export type OperationBudgetGrant = {
  version: '1';
  grantId: string;
  executionId: string;
  turnId: string | null;
  loopId: string;
  profileId: 'documents_chat_v1';
  policyVersion: '1';
  requestedPolicy: {
    normal: number;
    normalInferenceSoftLimit?: number;
    repair: number;
    closing: number;
    maxTokensPerInference: number;
    toolCalls: number;
    toolCallSoftLimit?: number;
    exactToolRepeatWarning?: boolean;
    exactToolRepeatBlockAfterWarning?: boolean;
    exactToolRepeatTerminateAfterBlock?: boolean;
  };
  effectivePolicy: {
    normal: number;
    normalInferenceSoftLimit?: number;
    repair: number;
    closing: number;
    maxTokensPerInference: number;
    toolCalls: number;
    toolCallSoftLimit?: number;
    exactToolRepeatWarning?: boolean;
    exactToolRepeatBlockAfterWarning?: boolean;
    exactToolRepeatTerminateAfterBlock?: boolean;
  };
  grantedAt: string;
};

export type OperationBudgetReservation = {
  version: '1';
  reservationId: string;
  grantId: string;
  operationId: string;
  operationKind: 'inference' | 'tool_call';
  bucket: OperationBudgetBucket;
  toolCallId?: string;
  operationFingerprint?: string;
  operationFingerprintVersion?: 'canonical_tool_input_v1';
  toolBatchSize?: number;
  toolBatchIndex?: number;
  phase: string;
  round: number;
  name: string;
  status: 'reserved' | 'denied' | 'consumed';
  reason?: string;
  decidedAt: string;
};

export type OperationBudgetProjection = {
  grants: Record<
    string,
    OperationBudgetGrant & {
      usage: Record<OperationBudgetBucket, OperationBudgetUsage>;
    }
  >;
  reservations: Record<string, OperationBudgetReservation>;
};

export type OperationBudgetSnapshot = {
  normal: OperationBudgetUsage;
  tool: OperationBudgetUsage;
};

export type BudgetSoftLimitSignal = {
  version: '1';
  grantId: string;
  operationKind: 'inference' | 'tool_call';
  bucket: 'normal' | 'tool';
  softLimit: number;
  hardLimit: number;
  committed: number;
  available: number;
  triggeringOperationId: string;
  decidedAt: string;
};

export type ExactToolRepeatWarningSignal = {
  version: '1';
  guardKind: 'immediate_exact_tool_repeat';
  action: 'warn';
  grantId: string;
  loopId: string;
  previousOperationId: string;
  triggeringOperationId: string;
  operationFingerprint: string;
  operationFingerprintVersion: 'canonical_tool_input_v1';
  decidedAt: string;
};

export type ExactToolRepeatBlockSignal = {
  version: '1';
  guardKind: 'immediate_exact_tool_repeat';
  action: 'block';
  grantId: string;
  loopId: string;
  previousOperationId: string;
  triggeringOperationId: string;
  warningAppliedToOperationId: string;
  operationFingerprint: string;
  operationFingerprintVersion: 'canonical_tool_input_v1';
  resultFingerprint: string;
  resultFingerprintVersion: 'tool_output_content_hash_v1';
  decidedAt: string;
};

export type ExactToolRepeatTerminateSignal = {
  version: '1';
  guardKind: 'immediate_exact_tool_repeat';
  action: 'terminate';
  grantId: string;
  loopId: string;
  previousOperationId: string;
  blockedOperationId: string;
  triggeringOperationId: string;
  warningAppliedToOperationId: string;
  blockResultAppliedToOperationId: string;
  operationFingerprint: string;
  operationFingerprintVersion: 'canonical_tool_input_v1';
  resultFingerprint: string;
  resultFingerprintVersion: 'tool_output_content_hash_v1';
  decidedAt: string;
};

export type ExactToolRepeatSignal =
  | ExactToolRepeatWarningSignal
  | ExactToolRepeatBlockSignal
  | ExactToolRepeatTerminateSignal;

export type ExactToolRepeatGuardState = {
  detections: number;
  warningIssued: boolean;
  warningPending: boolean;
  blocks: number;
  previousOperationId?: string;
  triggeringOperationId?: string;
  operationFingerprint?: string;
  operationFingerprintVersion?: 'canonical_tool_input_v1';
  warningAppliedToOperationId?: string;
  blockResultPending: boolean;
  blockResultAppliedToOperationId?: string;
  lastBlockedOperationId?: string;
  lastBlockedPreviousOperationId?: string;
  resultFingerprint?: string;
  resultFingerprintVersion?: 'tool_output_content_hash_v1';
  terminations: number;
  lastTerminatedOperationId?: string;
};

export type ProgressLedger = {
  version: '1';
  lastSequence: number;
  operations: {
    inference: ProgressCounter;
    tool_call: ProgressCounter;
  };
  inferencePhases: Record<string, ProgressCounter>;
  loops: Record<
    string,
    {
      agentName: string;
      loopKind: string;
      maxRounds: number;
      operations: {
        inference: ProgressCounter;
        tool_call: ProgressCounter;
      };
      inferencePhases: Record<string, ProgressCounter>;
    }
  >;
  promptTokens: ProgressTokenUsage;
  generatedTokens: ProgressTokenUsage;
  completeness: 'complete' | 'partial';
  operationBudget?: OperationBudgetProjection;
  loopGuards?: Record<string, { exactToolRepeat: ExactToolRepeatGuardState }>;
};

export type ProgressPolicyProjection = {
  version: '1';
  loops: Record<string, Record<string, unknown>>;
};

export type ProgressEvent = {
  sequence?: string | number;
  eventType: string;
  operationId?: string | null;
  attemptId?: string | null;
  payload: Record<string, unknown>;
};

const INFERENCE_PHASES = new Set([
  'direct_response',
  'agent_loop',
  'output_repair',
  'forced_finalization',
  'structured_output_repair',
  'memory_extraction',
]);

function counter(): ProgressCounter {
  return { started: 0, finished: 0, unfinished: 0, failed: 0 };
}

function tokenUsage(): ProgressTokenUsage {
  return { known: true, total: 0, unknownOperations: 0 };
}

function budgetUsage(
  granted: number,
  softLimit?: number,
  tracksWarning = false,
): OperationBudgetUsage {
  return {
    granted,
    reserved: 0,
    consumed: 0,
    available: granted,
    ...(softLimit === undefined
      ? {}
      : {
          softLimit,
          softLimitReached: false,
          ...(tracksWarning ? { softLimitWarningPending: false } : {}),
        }),
  };
}

function ensureBudget(ledger: ProgressLedger): OperationBudgetProjection {
  ledger.operationBudget ??= { grants: {}, reservations: {} };
  return ledger.operationBudget;
}

export function exactToolRepeatGuardSnapshot(
  ledger: ProgressLedger,
  grantId: string,
): ExactToolRepeatGuardState {
  const snapshot = structuredClone(
    ledger.loopGuards?.[grantId]?.exactToolRepeat ?? {
      detections: 0,
      warningIssued: false,
      warningPending: false,
      blocks: 0,
      blockResultPending: false,
      terminations: 0,
    },
  );
  snapshot.blocks ??= 0;
  snapshot.blockResultPending ??= false;
  snapshot.terminations ??= 0;
  return snapshot;
}

function applyBudgetGrantEvent(
  ledger: ProgressLedger,
  grant: OperationBudgetGrant | undefined,
): void {
  if (!grant?.grantId) return;
  const budget = ensureBudget(ledger);
  budget.grants[grant.grantId] ??= {
    ...structuredClone(grant),
    usage: {
      normal: budgetUsage(
        grant.effectivePolicy.normal,
        grant.effectivePolicy.normalInferenceSoftLimit,
        true,
      ),
      repair: budgetUsage(grant.effectivePolicy.repair),
      closing: budgetUsage(grant.effectivePolicy.closing),
      tool: budgetUsage(
        grant.effectivePolicy.toolCalls ?? 0,
        grant.effectivePolicy.toolCallSoftLimit,
      ),
    },
  };
}

function applyBudgetReservationEvent(
  ledger: ProgressLedger,
  reservation: OperationBudgetReservation | undefined,
): void {
  if (!reservation?.operationId) return;
  const budget = ensureBudget(ledger);
  if (budget.reservations[reservation.operationId]) return;
  const normalized = structuredClone(reservation);
  normalized.operationKind ??= 'inference';
  budget.reservations[reservation.operationId] = normalized;
  if (reservation.status !== 'reserved') return;
  const usage =
    budget.grants[reservation.grantId]?.usage[reservation.bucket];
  if (!usage) return;
  usage.reserved += 1;
  usage.available = Math.max(
    0,
    usage.granted - usage.reserved - usage.consumed,
  );
}

function applyBudgetEvent(
  ledger: ProgressLedger,
  event: ProgressEvent,
): boolean {
  if (event.eventType !== 'progress.reported') return false;
  if (event.payload.kind === 'budget_grant') {
    applyBudgetGrantEvent(
      ledger,
      event.payload.grant as OperationBudgetGrant | undefined,
    );
    return true;
  }
  if (event.payload.kind === 'budget_soft_limit_reached') {
    applyBudgetSoftLimit(
      ledger,
      event.payload.signal as BudgetSoftLimitSignal | undefined,
    );
    return true;
  }
  if (event.payload.kind === 'loop_guard_triggered') {
    applyLoopGuardEvent(
      ledger,
      event.payload.loopGuardSignal as ExactToolRepeatSignal | undefined,
    );
    return true;
  }
  if (event.payload.kind !== 'budget_reservation') return false;
  applyBudgetReservationEvent(
    ledger,
    event.payload.reservation as OperationBudgetReservation | undefined,
  );
  return true;
}

function applyBudgetSoftLimit(
  ledger: ProgressLedger,
  signal: BudgetSoftLimitSignal | undefined,
): void {
  if (!signal?.grantId) return;
  const usage =
    ensureBudget(ledger).grants[signal.grantId]?.usage[signal.bucket];
  if (usage && !usage.softLimitReached) {
    usage.softLimit = signal.softLimit;
    usage.softLimitReached = true;
    usage.softLimitReachedAt = signal.decidedAt;
    usage.softLimitTriggeringOperationId = signal.triggeringOperationId;
    if (signal.bucket === 'normal') usage.softLimitWarningPending = true;
  }
}

function applyLoopGuardEvent(
  ledger: ProgressLedger,
  signal: ExactToolRepeatSignal | undefined,
): void {
  if (!signal?.grantId) return;
  const guards = (ledger.loopGuards ??= {});
  if (signal.action === 'warn') {
    if (!guards[signal.grantId]) {
      guards[signal.grantId] = {
        exactToolRepeat: {
          detections: 1,
          warningIssued: true,
          warningPending: true,
          blocks: 0,
          blockResultPending: false,
          terminations: 0,
          previousOperationId: signal.previousOperationId,
          triggeringOperationId: signal.triggeringOperationId,
          operationFingerprint: signal.operationFingerprint,
          operationFingerprintVersion: signal.operationFingerprintVersion,
        },
      };
    }
    return;
  }
  const guard = guards[signal.grantId]?.exactToolRepeat;
  if (!guard?.warningAppliedToOperationId) return;
  guard.detections += 1;
  if (signal.action === 'terminate') {
    if (!guard.blockResultAppliedToOperationId) return;
    guard.terminations = (guard.terminations ?? 0) + 1;
    guard.lastTerminatedOperationId = signal.triggeringOperationId;
    return;
  }
  guard.blocks = (guard.blocks ?? 0) + 1;
  guard.blockResultPending = true;
  guard.lastBlockedOperationId = signal.triggeringOperationId;
  guard.lastBlockedPreviousOperationId = signal.previousOperationId;
  guard.resultFingerprint = signal.resultFingerprint;
  guard.resultFingerprintVersion = signal.resultFingerprintVersion;
}

function consumeBudgetReservation(
  ledger: ProgressLedger,
  event: ProgressEvent,
): void {
  if (
    event.eventType !== 'operation.started' ||
    (event.payload.operationKind !== 'inference' &&
      event.payload.operationKind !== 'tool_call')
  ) {
    return;
  }
  const operationId = readString(event.operationId);
  const reservation = ledger.operationBudget?.reservations[operationId];
  if (
    reservation?.status !== 'reserved' ||
    reservation.operationKind !== event.payload.operationKind
  ) {
    return;
  }
  const usage =
    ledger.operationBudget?.grants[reservation.grantId]?.usage[
      reservation.bucket
    ];
  if (!usage) return;
  reservation.status = 'consumed';
  usage.reserved = Math.max(0, usage.reserved - 1);
  usage.consumed += 1;
  usage.available = Math.max(
    0,
    usage.granted - usage.reserved - usage.consumed,
  );
  if (
    reservation.bucket === 'normal' &&
    event.payload.budgetSoftLimitWarningApplied === true
  ) {
    usage.softLimitWarningPending = false;
  }
  if (
    reservation.bucket === 'normal' &&
    event.payload.loopGuardWarningApplied === true
  ) {
    const guard = ledger.loopGuards?.[reservation.grantId]?.exactToolRepeat;
    if (guard?.warningPending) {
      guard.warningPending = false;
      guard.warningAppliedToOperationId = operationId;
    }
  }
  if (
    reservation.bucket === 'normal' &&
    event.payload.loopGuardBlockResultApplied === true
  ) {
    const guard = ledger.loopGuards?.[reservation.grantId]?.exactToolRepeat;
    if (guard?.blockResultPending) {
      guard.blockResultPending = false;
      guard.blockResultAppliedToOperationId = operationId;
    }
  }
}

function operationKey(event: ProgressEvent): string {
  return `${readString(event.operationId)}:${readString(event.attemptId)}`;
}

function inferencePhase(payload: Record<string, unknown>): string {
  const explicit = readString(payload.phase);
  if (INFERENCE_PHASES.has(explicit)) return explicit;
  const name = readString(payload.name);
  if (name === 'output_repair') return 'output_repair';
  if (name === 'forced_finalization') return 'forced_finalization';
  if (name === 'memory_extraction') return 'memory_extraction';
  if (name === 'structured_output_repair') return 'structured_output_repair';
  if (name === 'chat_with_tools') return 'agent_loop';
  return 'direct_response';
}

function consumeTokens(usage: ProgressTokenUsage, value: unknown): void {
  if (Number.isInteger(value) && Number(value) >= 0) {
    usage.total += Number(value);
    return;
  }
  usage.known = false;
  usage.unknownOperations += 1;
}

function recordStarted(counters: ProgressCounter[]): void {
  for (const value of counters) {
    value.started += 1;
    value.unfinished += 1;
  }
}

function recordFinished(counters: ProgressCounter[], failed: boolean): void {
  for (const value of counters) {
    value.finished += 1;
    value.unfinished = Math.max(0, value.unfinished - 1);
    if (failed) value.failed += 1;
  }
}

interface OperationStart {
  operationKind: 'inference' | 'tool_call';
  phase?: string;
  loopId?: string;
}

export function projectExecutionProgress(events: ProgressEvent[]): {
  policy: ProgressPolicyProjection | null;
  ledger: ProgressLedger;
} {
  const ledger: ProgressLedger = {
    version: '1',
    lastSequence: 0,
    operations: { inference: counter(), tool_call: counter() },
    inferencePhases: {},
    loops: {},
    promptTokens: tokenUsage(),
    generatedTokens: tokenUsage(),
    completeness: 'complete',
  };
  const policy: ProgressPolicyProjection = { version: '1', loops: {} };
  const starts = new Map<string, OperationStart>();

  for (const event of events) {
    ledger.lastSequence = Math.max(
      ledger.lastSequence,
      Number(event.sequence ?? 0),
    );
    if (applyBudgetEvent(ledger, event)) continue;
    if (applyPolicySnapshot(policy, event)) continue;
    projectOperationEvent(ledger, event, starts);
  }

  ledger.completeness = Object.values(ledger.operations).some(
    (value) => value.unfinished > 0,
  )
    ? 'partial'
    : 'complete';
  return {
    policy: Object.keys(policy.loops).length ? policy : null,
    ledger,
  };
}

function projectOperationEvent(
  ledger: ProgressLedger,
  event: ProgressEvent,
  starts: Map<string, OperationStart>,
): void {
  const kind = event.payload.operationKind;
  if (kind !== 'inference' && kind !== 'tool_call') return;
  const key = operationKey(event);
  if (event.eventType === 'operation.started') {
    starts.set(key, projectOperationStart(ledger, event, kind));
  } else if (event.eventType === 'operation.finished') {
    const start = starts.get(key);
    if (start) projectOperationFinish(ledger, event, start);
  }
}

function applyPolicySnapshot(
  policy: ProgressPolicyProjection,
  event: ProgressEvent,
): boolean {
  if (
    event.eventType !== 'progress.reported' ||
    event.payload.kind !== 'policy_snapshot'
  )
    return false;
  const snapshot = event.payload.policy;
  if (snapshot && typeof snapshot === 'object') {
    const value = snapshot as Record<string, unknown>;
    const loopId = readString(value.loopId);
    if (loopId) policy.loops[loopId] = structuredClone(value);
  }
  return true;
}

function projectOperationStart(
  ledger: ProgressLedger,
  event: ProgressEvent,
  operationKind: OperationStart['operationKind'],
): OperationStart {
  consumeBudgetReservation(ledger, event);
  const phase =
    operationKind === 'inference' ? inferencePhase(event.payload) : undefined;
  const loopId = event.payload.loopId
    ? readString(event.payload.loopId)
    : undefined;
  const counters = [ledger.operations[operationKind]];
  if (phase) {
    ledger.inferencePhases[phase] ??= counter();
    counters.push(ledger.inferencePhases[phase]);
  }
  if (loopId) {
    const loop = (ledger.loops[loopId] ??= {
      agentName: readString(event.payload.agentName),
      loopKind: readString(event.payload.loopKind),
      maxRounds: Number(event.payload.maxRounds),
      operations: { inference: counter(), tool_call: counter() },
      inferencePhases: {},
    });
    counters.push(loop.operations[operationKind]);
    if (phase) {
      loop.inferencePhases[phase] ??= counter();
      counters.push(loop.inferencePhases[phase]);
    }
  }
  recordStarted(counters);
  return { operationKind, phase, loopId };
}

function projectOperationFinish(
  ledger: ProgressLedger,
  event: ProgressEvent,
  start: OperationStart,
): void {
  const counters = [ledger.operations[start.operationKind]];
  if (start.phase) {
    counters.push(ledger.inferencePhases[start.phase]);
  }
  if (start.loopId) {
    const loop = ledger.loops[start.loopId];
    counters.push(loop.operations[start.operationKind]);
    if (start.phase) {
      counters.push(loop.inferencePhases[start.phase]);
    }
  }
  recordFinished(counters, event.payload.status === 'failed');
  if (start.operationKind === 'inference') {
    const metrics =
      event.payload.metrics && typeof event.payload.metrics === 'object'
        ? (event.payload.metrics as Record<string, unknown>)
        : {};
    consumeTokens(ledger.promptTokens, metrics.promptTokens);
    consumeTokens(ledger.generatedTokens, metrics.generatedTokens);
  }
}
