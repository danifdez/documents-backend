import { Permission } from '../auth/permission.enum';
import { canonicalHash } from './execution-canonical';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ExecutionEntity } from './execution.entity';
import { ExecutionStepEntity } from './execution-step.entity';
import { ExecutionStepKind } from './execution-step-kind.enum';

// Consent is an explicit header; neither permissions nor ownership come from a DTO.
export function authorizeInferenceCapture(
  user: unknown,
  consent?: string,
): boolean {
  if (consent !== 'granted') return false;
  const authenticated = user as
    { userId?: unknown; permissions?: Record<string, boolean> } | undefined;
  if (
    !authenticated?.userId ||
    authenticated.permissions?.[Permission.EXPORT] !== true
  ) {
    throw new ForbiddenException(
      'Authenticated export permission is required to capture inference evidence',
    );
  }
  return true;
}

export const INFERENCE_EXCHANGE_KIND = 'inference_exchange';
export function inferenceCaptureAuthorization(ownerPrincipal?: string) {
  if (
    !ownerPrincipal ||
    ['standalone', 'system'].includes(ownerPrincipal) ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(ownerPrincipal)
  ) {
    throw new ForbiddenException(
      'Inference capture requires an authenticated owner',
    );
  }
  return {
    schemaVersion: 'inference-capture/1',
    purpose: 'evaluation',
    authorizedBy: ownerPrincipal,
  };
}

export function inferenceCaptureAuthorized(
  execution: ExecutionEntity,
  step: ExecutionStepEntity,
): boolean {
  const grant = step.work?.inferenceCapture as
    Record<string, unknown> | undefined;
  return (
    step.stepKind === ExecutionStepKind.INFERENCE &&
    !['standalone', 'system'].includes(execution.ownerPrincipal) &&
    grant?.schemaVersion === 'inference-capture/1' &&
    grant.purpose === 'evaluation' &&
    grant.authorizedBy === execution.ownerPrincipal
  );
}

export function assertInferenceExchange(
  body: Buffer,
  execution: ExecutionEntity,
  step: ExecutionStepEntity,
  attemptId: string,
): void {
  if (!inferenceCaptureAuthorized(execution, step))
    rejectInvalidInferenceExchange();
  let value: InferenceExchangeValue;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    rejectInvalidInferenceExchange();
  }
  assertInferenceExchangeEnvelope(value, execution, step, attemptId);
  assertInferenceExchangeRequest(value);
  assertInferenceExchangeKeys(value, [
    'schemaVersion',
    'executionId',
    'stepId',
    'operationId',
    'attemptId',
    'callIndex', 'startedAt', 'finishedAt', 'durationMs', 'status', 'request', 'response',
  ]);
  assertInferenceExchangeKeys(value.request, [
    'method',
    'path',
    'mediaType',
    'bodyBase64',
  ]);
  if (value.response !== null)
    assertInferenceExchangeKeys(value.response, [
      'status',
      'bodyBase64',
      'omissionReason',
    ]);
  assertInferenceExchangeBase64(value.request.bodyBase64);
  assertInferenceExchangeResponse(value);
  assertInferenceExchangeCompleted(value);
}

type InferenceExchangeValue = Record<string, any>;

function rejectInvalidInferenceExchange(): never {
  throw new BadRequestException('invalid_inference_exchange');
}

function assertInferenceExchangeEnvelope(
  value: InferenceExchangeValue,
  execution: ExecutionEntity,
  step: ExecutionStepEntity,
  attemptId: string,
): void {
  if (
    value?.schemaVersion !== 'inference-exchange/1' ||
    value.executionId !== execution.executionId ||
    value.stepId !== step.stepId ||
    value.operationId !== step.operationId ||
    value.attemptId !== attemptId
  )
    rejectInvalidInferenceExchange();
  if (
    ![
    'started', 'completed', 'http_error', 'transport_error', 'invalid_response', 'response_too_large',
    ].includes(value.status)
  )
    rejectInvalidInferenceExchange();
}

function assertInferenceExchangeRequest(value: InferenceExchangeValue): void {
  if (
    !Number.isInteger(value.callIndex) ||
    value.callIndex < 1 ||
    value.callIndex > 4 ||
    value.request?.method !== 'POST' ||
    !['/completion', '/v1/chat/completions'].includes(value.request?.path)
  )
    rejectInvalidInferenceExchange();
}

function assertInferenceExchangeKeys(object: unknown, allowed: string[]): void {
  if (
    !object ||
    typeof object !== 'object' ||
    Array.isArray(object) ||
    Object.keys(object).some((key) => !allowed.includes(key))
  )
    rejectInvalidInferenceExchange();
}

function assertInferenceExchangeBase64(encoded: unknown): void {
  if (typeof encoded !== 'string' || encoded.length > 2_796_204)
    rejectInvalidInferenceExchange();
  const decoded = Buffer.from(encoded as string, 'base64');
  if (
    decoded.length > 2 * 1024 * 1024 ||
    decoded.toString('base64') !== encoded
  )
    rejectInvalidInferenceExchange();
}

function assertInferenceExchangeResponse(value: InferenceExchangeValue): void {
  if (value.response !== null) {
    if (
      !Number.isInteger(value.response?.status) ||
      value.response.status < 100 ||
      value.response.status > 599
    )
      rejectInvalidInferenceExchange();
    if (value.response.bodyBase64 !== null)
      assertInferenceExchangeBase64(value.response.bodyBase64);
    else if (
      value.status !== 'response_too_large' ||
      value.response.omissionReason !== 'size_limit'
    )
      rejectInvalidInferenceExchange();
  }
}

function assertInferenceExchangeCompleted(value: InferenceExchangeValue): void {
  if (
    value.status === 'completed' &&
    (value.response === null ||
      typeof value.response?.bodyBase64 !== 'string' ||
      value.response.status < 200 ||
      value.response.status >= 300)
  )
    rejectInvalidInferenceExchange();
}

export const INFERENCE_RUNTIME_KIND = 'inference_runtime';

export function assertInferenceRuntimeCapture(
  body: Buffer,
  execution: ExecutionEntity,
  step: ExecutionStepEntity,
  attemptId: string,
): boolean {
  const value = parseInferenceRuntimeCaptureBody(body);
  if (!Object.hasOwn(value, 'templates')) return false;
  const pool = value.templates;
  if (!pool || typeof pool !== 'object' || Array.isArray(pool))
    rejectInvalidInferenceRuntime();
  if (Object.keys(pool).length === 0) return false;
  validateInferenceRuntimeIdentity(value, execution, step, attemptId);
  validateInferenceRuntimeCallLimits(value.calls, pool);
  validateInferenceRuntimeTemplates(value.calls, pool);
  return true;
}

function parseInferenceRuntimeCaptureBody(body: Buffer): Record<string, any> {
  let value: Record<string, any>;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    rejectInvalidInferenceRuntime();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    rejectInvalidInferenceRuntime();
  return value;
}

function validateInferenceRuntimeIdentity(
  value: Record<string, any>,
  execution: ExecutionEntity,
  step: ExecutionStepEntity,
  attemptId: string,
): void {
  if (
    !inferenceCaptureAuthorized(execution, step) ||
    value.schemaVersion !== 'inference-runtime/1' ||
    value.executionId !== execution.executionId ||
    value.stepId !== step.stepId ||
    value.operationId !== step.operationId ||
    value.attemptId !== attemptId
  )
    rejectInvalidInferenceRuntime();
}

function validateInferenceRuntimeCallLimits(
  calls: unknown,
  pool: Record<string, any>,
): void {
  if (
    !Array.isArray(calls) ||
    calls.length > 128 ||
    Object.keys(pool).length > 256
  )
    rejectInvalidInferenceRuntime();
}

function validateInferenceRuntimeTemplates(
  calls: Array<{
    callIndex: number;
    engine?: { properties?: Record<string, unknown> };
  }>,
  pool: Record<string, any>,
): void {
  const references = inferenceRuntimeTemplateReferences(calls);
  for (const [hash, template] of Object.entries(pool)) {
    if (
      typeof template !== 'string' ||
      template.length === 0 ||
      template.length > 256 * 1024 ||
      Buffer.from(template, 'utf8').toString('utf8') !== template ||
      !references.has(hash) ||
      canonicalHash(template) !== hash
    )
      rejectInvalidInferenceRuntime();
  }
  if (Buffer.byteLength(JSON.stringify(pool), 'utf8') > 256 * 1024)
    rejectInvalidInferenceRuntime();
}

function inferenceRuntimeTemplateReferences(
  calls: Array<{
    callIndex: number;
    engine?: { properties?: Record<string, unknown> };
  }>,
): Set<string> {
  const references = new Set<string>();
  for (const [index, call] of calls.entries()) {
    if (call?.callIndex !== index + 1) rejectInvalidInferenceRuntime();
    const properties = call.engine?.properties ?? {};
    for (const name of ['chatTemplateHash', 'toolTemplateHash']) {
      if (Object.hasOwn(properties, name)) {
        const hash = properties[name];
        if (typeof hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(hash))
          rejectInvalidInferenceRuntime();
        references.add(hash);
      }
    }
  }
  return references;
}

function rejectInvalidInferenceRuntime(): never {
  throw new BadRequestException('invalid_inference_runtime');
}
