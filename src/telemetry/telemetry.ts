import type { WorkspaceHit } from '../vector/vector-store.service';
import {
  context,
  createContextKey,
  type Context,
  type HrTime,
  type Span,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import {
  hrTime,
  parseKeyPairsIntoRecord,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import type { IncomingMessage } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AgentOptions } from 'node:https';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  AlwaysOnSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import type { Request, Response, NextFunction } from 'express';
import { ExecutionEventSnapshot } from './execution-lifecycle';

export type TraceContext = { traceparent: string; experimentId?: string };
const experimentKey = createContextKey('documents.telemetry.experiment');
const experimentProviders = new Map<string, TracerProvider>();
let telemetryEndpoint = '';
let exporterHeaders: Record<string, string> = {};
let exporterAgentOptions: AgentOptions = {};
type ExporterOptions = NonNullable<
  ConstructorParameters<typeof OTLPTraceExporter>[0]
>;
let exporterCompression: ExporterOptions['compression'];

function certificateFromEnvironment(name: string): Buffer | undefined {
  const path =
    process.env[`OTEL_EXPORTER_OTLP_TRACES_${name}`] ||
    process.env[`OTEL_EXPORTER_OTLP_${name}`];
  if (!path) return undefined;
  try {
    return readFileSync(path);
  } catch {
    console.warn('OpenTelemetry could not read an exporter certificate or key');
    return undefined;
  }
}

function validExperimentId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

function providerFor(experimentId?: string): TracerProvider {
  if (!experimentId) return provider!;
  let selected = experimentProviders.get(experimentId);
  if (!selected) {
    const headers = Object.fromEntries(
      Object.entries(exporterHeaders).filter(
        ([key]) => key.toLowerCase() !== 'x-mlflow-experiment-id',
      ),
    );
    selected = makeProvider({
      ...headers,
      'x-mlflow-experiment-id': experimentId,
    });
    experimentProviders.set(experimentId, selected);
  }
  return selected;
}

function tracerFor(experimentId?: string) {
  return providerFor(experimentId).getTracer('documents-backend');
}

function makeProvider(headers?: Record<string, string>): TracerProvider {
  return new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'documents-backend' }),
    sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
    spanLimits: {
      attributeCountLimit: 24,
      attributeValueLengthLimit: captureRetrievalContent() ? 16384 : 160,
      eventCountLimit: 0,
      linkCountLimit: 0,
    },
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({
          url: telemetryEndpoint,
          timeoutMillis: 3000,
          ...(headers
            ? {
                headers,
                httpAgentOptions: exporterAgentOptions,
                compression: exporterCompression,
              }
            : {}),
        }),
        maxQueueSize: 512,
        maxExportBatchSize: 64,
        scheduledDelayMillis: 1000,
        exportTimeoutMillis: 3000,
      }),
    ],
  });
}
let provider: TracerProvider | undefined;
let executionsOnly = false;
const w3c = new W3CTraceContextPropagator();
const requestArrival = new WeakMap<IncomingMessage, HrTime>();
const inboundRequestKey = createContextKey(
  'documents.telemetry.inbound_request',
);

interface InboundRequest {
  request: Request;
  response: Response;
  parent: Context;
  arrivedAt: HrTime;
  span?: Span;
}

export function recordRequestArrival(request: IncomingMessage): void {
  if (provider) requestArrival.set(request, hrTime());
}

// Persist the W3C trace parent and the validated experiment identifier.
// Never propagate baggage, tracestate, arbitrary headers, or product content.
export function safeTraceContext(value: unknown): TraceContext | null {
  const parent = (value as TraceContext)?.traceparent;
  if (
    typeof parent !== 'string' ||
    parent.length !== 55 ||
    !/^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-0[01]$/.test(parent)
  )
    return null;
  const experimentId = (value as TraceContext)?.experimentId;
  return validExperimentId(experimentId)
    ? { traceparent: parent, experimentId }
    : { traceparent: parent };
}

export function safeEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      value.length <= 2048 &&
      !/[\s\\]/.test(value) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          ['127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

export function configureTelemetry(): void {
  try {
    configureTelemetryInternal();
  } finally {
    // The exporter snapshots endpoints, headers and TLS credentials. Do not pass
    // them on to Puppeteer or other child processes.
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('OTEL_EXPORTER_OTLP')) delete process.env[key];
    }
  }
}

function configureTelemetryInternal(): void {
  if (process.env.TELEMETRY === 'false') return;
  if (
    provider ||
    (process.env.TELEMETRY !== 'true' &&
      process.env.OTEL_SDK_DISABLED === 'true')
  )
    return;
  const simpleConfig = process.env.TELEMETRY === 'true';
  const endpoint = simpleConfig
    ? process.env.TELEMETRY_URL || ''
    : process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/$/, '') +
        '/v1/traces';
  if (
    !simpleConfig &&
    !process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT &&
    !process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  )
    return;
  const protocol =
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ||
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
  if (
    !safeEndpoint(endpoint) ||
    (endpoint.startsWith('https:') &&
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') ||
    (!simpleConfig && protocol && protocol !== 'http/protobuf')
  ) {
    console.warn('OpenTelemetry disabled: invalid endpoint or protocol');
    return;
  }
  executionsOnly = process.env.OTEL_DOCUMENTS_EXECUTIONS_ONLY === 'true';
  if (
    simpleConfig &&
    !process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS &&
    !process.env.OTEL_EXPORTER_OTLP_HEADERS
  ) {
    process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = 'x-mlflow-experiment-id=0';
  }
  telemetryEndpoint = endpoint;
  const compression =
    process.env.OTEL_EXPORTER_OTLP_TRACES_COMPRESSION ||
    process.env.OTEL_EXPORTER_OTLP_COMPRESSION;
  exporterCompression =
    compression === 'gzip'
      ? (compression as ExporterOptions['compression'])
      : undefined;
  exporterAgentOptions = {
    ca: certificateFromEnvironment('CERTIFICATE'),
    cert: certificateFromEnvironment('CLIENT_CERTIFICATE'),
    key: certificateFromEnvironment('CLIENT_KEY'),
    keepAlive: true,
  };
  exporterHeaders = parseKeyPairsIntoRecord(
    process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS ||
      process.env.OTEL_EXPORTER_OTLP_HEADERS ||
      '',
  );
  provider = makeProvider();
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  propagation.setGlobalPropagator(w3c);
}

export async function shutdownTelemetry(): Promise<void> {
  await Promise.all([
    provider?.shutdown(),
    ...[...experimentProviders.values()].map((item) => item.shutdown()),
  ]);
  experimentProviders.clear();
}

const httpMethods = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'CONNECT',
  'TRACE',
  'QUERY',
]);

function revisionAttributes(parent: Context): Record<string, string> {
  const branch = process.env.TRAINER_GIT_BRANCH;
  const commit = process.env.TRAINER_GIT_COMMIT;
  const isRoot = !trace.getSpanContext(parent);
  const attributes: Record<string, string> = {};
  if (branch) {
    attributes['git.branch'] = branch;
    if (isRoot) attributes['mlflow.traceTag.git.branch'] = branch;
  }
  if (commit) {
    attributes['git.commit'] = commit;
    if (isRoot) attributes['mlflow.traceTag.git.commit'] = commit;
  }
  return attributes;
}

function beginRequestSpan(inbound: InboundRequest): Span {
  if (inbound.span) return inbound.span;
  const { request, response, arrivedAt, parent } = inbound;
  const method = httpMethods.has(request.method) ? request.method : '_OTHER';
  const name = method === '_OTHER' ? 'HTTP' : method;
  const span = tracerFor(
    parent.getValue(experimentKey) as string | undefined,
  ).startSpan(
    name,
    {
      kind: SpanKind.SERVER,
      startTime: arrivedAt,
      attributes: {
        ...revisionAttributes(parent),
        'http.request.method': method,
      },
    },
    parent,
  );
  inbound.span = span;
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    const route = request.route?.path;
    // Route templates are supplied by the router, never by the raw URL.
    if (typeof route === 'string') {
      span.setAttribute('http.route', route);
      span.updateName(`${name} ${route}`);
    }
    if (response.headersSent)
      span.setAttribute('http.response.status_code', response.statusCode);
    if (!response.writableFinished) {
      span.setAttribute('error.type', 'connection_closed');
      span.setStatus({ code: SpanStatusCode.ERROR });
    } else if (response.statusCode >= 500) {
      span.setAttribute('error.type', String(response.statusCode));
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end();
  };
  response.once('finish', end);
  response.once('close', end);
  return span;
}

export function traceRequest(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!provider) {
    next();
    return;
  }
  const carrier =
    safeTraceContext({ traceparent: req.headers.traceparent }) ?? {};
  const experiment = req.headers['x-mlflow-experiment-id'];
  if (experiment !== undefined && !validExperimentId(experiment)) {
    res.status(400).end();
    return;
  }
  const parent = propagation
    .extract(ROOT_CONTEXT, carrier)
    .setValue(experimentKey, experiment);
  const inbound: InboundRequest = {
    request: req,
    response: res,
    parent,
    arrivedAt: requestArrival.get(req) ?? hrTime(),
  };
  requestArrival.delete(req);
  const requestContext = parent.setValue(inboundRequestKey, inbound);
  // In executions-only mode, start the HTTP span only if this request creates work.
  const active = executionsOnly
    ? requestContext
    : trace.setSpan(requestContext, beginRequestSpan(inbound));
  context.with(active, next);
}

export function isTelemetryEnabled(): boolean {
  return Boolean(provider);
}

export function executionTraceContext(
  inherited?: TraceContext | null,
): TraceContext | null {
  if (!provider) return null;
  const parent = safeTraceContext(inherited);
  if (parent) return parent;
  let ctx = context.active();
  const inbound = ctx.getValue(inboundRequestKey) as InboundRequest | undefined;
  if (
    inbound &&
    !inbound.response.writableEnded &&
    !inbound.response.destroyed
  ) {
    ctx = trace.setSpan(ctx, beginRequestSpan(inbound));
  }
  if (!trace.getSpanContext(ctx)) {
    const anchor = tracerFor(
      ctx.getValue(experimentKey) as string | undefined,
    ).startSpan(
      'Background execution context',
      {
        kind: SpanKind.INTERNAL,
        attributes: revisionAttributes(ctx),
      },
      ctx,
    );
    ctx = trace.setSpan(ROOT_CONTEXT, anchor);
    anchor.end();
  }
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  return safeTraceContext({
    ...carrier,
    experimentId: ctx.getValue(experimentKey),
  });
}

export function recordExecutionEvent(event: ExecutionEventSnapshot): void {
  if (!provider) return;
  const metadata = event.metadata;
  if (
    !metadata ||
    (executionsOnly &&
      metadata.attributes['execution.event.type'] === 'artifact.expired')
  )
    return;
  const carrier = safeTraceContext(event.traceContext);
  const parent = carrier
    ? propagation.extract(ROOT_CONTEXT, carrier)
    : ROOT_CONTEXT;
  const selected = providerFor(carrier?.experimentId);
  const span = selected.getTracer('documents-backend').startSpan(
    metadata.name,
    {
      kind: SpanKind.INTERNAL,
      attributes: { ...revisionAttributes(parent), ...metadata.attributes },
      startTime: metadata.startedAt,
    },
    parent,
  );
  if (metadata.failed) span.setStatus({ code: SpanStatusCode.ERROR });
  span.end(metadata.occurredAt);
  if (executionsOnly && metadata.rootCompleted) {
    // The evaluator waits for the committed terminal event. Never block publication.
    void selected.forceFlush({ timeoutMillis: 3000 }).catch(() => {
      console.warn('OpenTelemetry span flush failed or timed out');
    });
  }
}

export function tracedWork(
  work: Record<string, unknown>,
  saved: unknown,
): Record<string, unknown> {
  const rest = { ...work };
  delete rest.traceContext;
  const carrier = safeTraceContext(saved);
  return carrier ? { ...rest, traceContext: carrier } : rest;
}

function captureRetrievalContent(): boolean {
  const mode =
    process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT ??
    process.env.OTEL_CAPTURE_CONTENT;
  return (
    process.env.TELEMETRY === 'true' ||
    ['SPAN_ONLY', 'SPAN_AND_EVENT'].includes(mode?.toUpperCase() ?? '')
  );
}

export async function traceRetrieval(
  saved: unknown,
  query: string,
  search: () => Promise<WorkspaceHit[]>,
): Promise<WorkspaceHit[]> {
  const carrier = safeTraceContext(saved);
  if (!provider || !carrier) return search();
  const parent = propagation.extract(ROOT_CONTEXT, carrier);
  const span = tracerFor(carrier.experimentId).startSpan(
    'Retrieve documents',
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        ...revisionAttributes(parent),
        'gen_ai.operation.name': 'retrieval',
      },
    },
    parent,
  );
  try {
    const hits = await search();
    if (captureRetrievalContent() && span.isRecording()) {
      span.setAttribute('gen_ai.retrieval.query.text', query);
      const documents = hits.flatMap(({ metadata, score }) =>
        metadata.source_id != null && metadata.part_number != null
          ? [
              {
                id:
                  String(metadata.source_id) +
                  ':' +
                  String(metadata.part_number),
                score,
              },
            ]
          : [],
      );
      span.setAttribute(
        'gen_ai.retrieval.documents',
        JSON.stringify(documents),
      );
    }
    return hits;
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}
