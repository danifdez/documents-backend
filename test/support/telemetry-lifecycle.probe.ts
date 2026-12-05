import { strict as assert } from 'assert';
import { Controller, Get, Post, Res, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import type { Response } from 'express';
import { TelemetryModule } from '../../src/telemetry/telemetry.module';
import { executionEventMetadata } from '../../src/telemetry/execution-lifecycle';
import {
  executionTraceContext,
  recordExecutionEvent,
  recordRequestArrival,
} from '../../src/telemetry/telemetry';

@Controller('probe')
class ProbeController {
  @Post('interrupted')
  interrupted(@Res() response: Response) {
    executionTraceContext();
    response.destroy();
  }

  @Get('read-only')
  readOnly() {
    return { ok: true };
  }

  @Post()
  async probe() {
    await Promise.resolve();
    const traceContext = executionTraceContext();
    const occurredAt = new Date().toISOString();
    for (const eventType of ['execution.created', 'artifact.expired']) {
      const metadata = executionEventMetadata({
        traceContext,
        envelope: { eventType, occurredAt },
      });
      assert.ok(metadata);
      recordExecutionEvent({ traceContext, metadata });
    }
    return traceContext;
  }
}

async function main(): Promise<void> {
  // Export only to the ephemeral receiver, using no operator credentials.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('OTEL_EXPORTER_OTLP')) delete process.env[key];
  }
  delete process.env.OTEL_SDK_DISABLED;
  const executionsOnly = process.argv.includes('--executions-only');
  process.env.OTEL_DOCUMENTS_EXECUTIONS_ONLY = String(executionsOnly);
  const chunks: Buffer[] = [];
  const experimentIds: Array<string | undefined> = [];
  const received = new Map<string, Buffer[]>();
  const routing = process.argv.includes('--routing');
  const receiver = createServer((req, res) => {
    experimentIds.push(
      req.headers['x-mlflow-experiment-id'] as string | undefined,
    );
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      const id = String(req.headers['x-mlflow-experiment-id'] || '');
      const batch = received.get(id) || [];
      batch.push(chunk);
      received.set(id, batch);
    });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/x-protobuf');
      res.end();
    });
  });
  await new Promise<void>((resolve) =>
    receiver.listen(0, '127.0.0.1', resolve),
  );
  const port = (receiver.address() as AddressInfo).port;
  if (process.argv.includes('--simple')) {
    process.env.TELEMETRY = 'true';
    if (process.argv.includes('--custom-experiment')) {
      process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS =
        'x-mlflow-experiment-id=42';
    }
    process.env.TELEMETRY_URL = `http://127.0.0.1:${port}/v1/traces`;
  } else {
    delete process.env.TELEMETRY;
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${port}/v1/traces`;
  }
  let app: INestApplication | undefined;
  try {
    const module = await Test.createTestingModule({
      imports: [TelemetryModule],
      controllers: [ProbeController],
    }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    const lifecycle = app.get(TelemetryModule);
    let shutdownCalls = 0;
    const shutdown = lifecycle.onApplicationShutdown.bind(lifecycle);
    lifecycle.onApplicationShutdown = async () => {
      shutdownCalls++;
      await shutdown();
    };
    app.getHttpServer().prependListener('request', recordRequestArrival);
    await app.listen(0, '127.0.0.1');
    const readOnly = await fetch(`${await app.getUrl()}/probe/read-only`);
    assert.equal(readOnly.status, 200);
    await assert.rejects(
      fetch((await app.getUrl()) + '/probe/interrupted', { method: 'POST' }),
    );
    const roots = [
      '0123456789abcdef0123456789abcdef',
      'fedcba9876543210fedcba9876543210',
    ];
    const url = `${await app.getUrl()}/probe?token=PRIVATE_REQUEST_SECRET`;
    const saved = await Promise.all(
      roots.map(async (root, index) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            authorization: 'Bearer PRIVATE_REQUEST_SECRET',
            baggage: 'key=PRIVATE_REQUEST_SECRET',
            traceparent: `00-${root}-0123456789abcdef-01`,
            ...(routing
              ? { 'x-mlflow-experiment-id': String(index + 11) }
              : {}),
          },
          body: 'PRIVATE_REQUEST_SECRET',
        });
        assert.equal(response.status, 201);
        return response.json();
      }),
    );
    const traceIds = saved.map((item) => item.traceparent.slice(3, 35));
    assert.deepEqual(traceIds, roots);
    if (routing)
      assert.deepEqual(
        saved.map((item) => item.experimentId),
        ['11', '12'],
      );
    await app.close();
    app = undefined;
    assert.ok(shutdownCalls > 0);
    const wire = Buffer.concat(chunks);
    assert.ok(wire.length > 0);
    if (routing) {
      for (let i = 0; i < roots.length; i++) {
        const body = Buffer.concat(received.get(String(i + 11)) || []);
        assert.ok(body.includes(Buffer.from(roots[i], 'hex')));
        assert.ok(body.includes(Buffer.from('Execution created')));
        assert.equal(body.includes(Buffer.from(roots[1 - i], 'hex')), false);
      }
    } else if (process.argv.includes('--simple')) {
      const expected = process.argv.includes('--custom-experiment')
        ? '42'
        : '0';
      assert.ok(experimentIds.every((id) => id === expected));
    }
    assert.equal(wire.includes(Buffer.from('PRIVATE_REQUEST_SECRET')), false);
    assert.equal(wire.includes(Buffer.from('POST /probe')), true);
    assert.equal(wire.includes(Buffer.from('connection_closed')), true);
    assert.equal(
      wire.includes(Buffer.from('GET /probe/read-only')),
      !executionsOnly,
    );
    assert.equal(wire.includes(Buffer.from('Execution created')), true);
    assert.equal(
      wire.includes(Buffer.from('Artifact expired')),
      !executionsOnly,
    );
    console.log(
      JSON.stringify({
        exported: true,
        contextsIsolated: true,
        privateContentAbsent: true,
      }),
    );
  } finally {
    await app?.close();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
