import { execFile } from 'child_process';
import { resolve } from 'path';
import { promisify } from 'util';

describe('Nest telemetry lifecycle', () => {
  it.each([
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, true, true],
  ])(
    'exports metadata with executions-only %s, simple configuration %s and custom experiment %s',
    async (executionsOnly, simple, customExperiment) => {
      // Exercise the SDK's dynamic imports outside Jest's VM, without changing
      // the project's test commands or replacing the real OTLP exporter.
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          '-r',
          'ts-node/register',
          resolve(__dirname, '../../support/telemetry-lifecycle.probe.ts'),
          ...(executionsOnly ? ['--executions-only'] : []),
          ...(simple ? ['--simple'] : []),
          ...(customExperiment ? ['--custom-experiment'] : []),
        ],
        { cwd: resolve(__dirname, '../../..'), timeout: 15000 },
      );
      expect(JSON.parse(stdout)).toEqual({
        exported: true,
        contextsIsolated: true,
        privateContentAbsent: true,
      });
    },
    20000,
  );
  it('routes concurrent requests to their own experiment', async () => {
    await promisify(execFile)(
      process.execPath,
      [
        '-r',
        'ts-node/register',
        resolve(__dirname, '../../support/telemetry-lifecycle.probe.ts'),
        '--simple',
        '--routing',
      ],
      { cwd: resolve(__dirname, '../../..'), timeout: 15000 },
    );
  }, 20000);
});
