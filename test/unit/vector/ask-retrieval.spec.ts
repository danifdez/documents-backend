import type { EntityManager } from 'typeorm';
import { ExecutionEventEntity } from '../../../src/execution/execution-event.entity';
import { ExecutionEntity } from '../../../src/execution/execution.entity';
import { ExecutionStepEntity } from '../../../src/execution/execution-step.entity';
import { ExecutionStepStatus } from '../../../src/execution/execution-step-status.enum';
import { ExecutionOperationEntity } from '../../../src/execution/execution-operation.entity';
import { releaseExecutionStepDependents } from '../../../src/execution/execution-step.service';
import type { ExecutionArtifactStorageService } from '../../../src/execution/execution-artifact-storage.service';
import { RETRIEVAL_INPUT } from '../../../src/vector/ask-retrieval';

describe('Ask retrieval dependency', () => {
  function fixture(overrides = {}) {
    const candidate = {
      stepId: 'generate',
      executionId: 'ask',
      status: ExecutionStepStatus.BLOCKED,
      work: { taskType: 'ask', coordination: { kind: RETRIEVAL_INPUT } },
      inputArtifactRefs: [],
      operationId: 'op-2',
      version: 1,
    };
    const previous = {
      stepId: 'embed',
      executionId: 'ask',
      status: ExecutionStepStatus.COMPLETED,
      work: { taskType: 'search' },
      result: {
        kind: 'service',
        value: {
          queryEmbedding: Array(768).fill(1),
          limit: 5,
          score_threshold: 0.35,
          projectId: 99,
        },
      },
    };
    const execution = {
      taskType: 'ask',
      rootExecutionId: 'root',
      payload: { question: 'When?', projectId: 2, ...overrides },
    };
    const stepRepo = {
      findOneBy: jest.fn(async ({ stepId }) =>
        stepId === 'generate' ? candidate : previous,
      ),
      save: jest.fn(),
    };
    const storage = { save: jest.fn() };
    const manager = {
      query: jest.fn().mockResolvedValueOnce([{ step_id: 'generate' }]),
      getRepository: (entity: unknown) => {
        if (entity === ExecutionEventEntity)
          return { findOne: async () => ({ eventId: 'finished' }) };
        if (entity === ExecutionEntity)
          return { findOneBy: async () => execution };
        if (entity === ExecutionStepEntity) return stepRepo;
        if (entity === ExecutionOperationEntity)
          return { findOneBy: async () => ({}), save: jest.fn() };
        throw new Error('Unexpected repository');
      },
    };
    const release = () =>
      releaseExecutionStepDependents(
        manager as unknown as EntityManager,
        'embed',
        storage as unknown as ExecutionArtifactStorageService,
      );
    return { release, candidate, previous, manager, storage };
  }

  it('freezes the selected project passages before generation', async () => {
    const { release, candidate, manager, storage } = fixture();
    const hit = {
      text: 'answer',
      score: 0.35,
      metadata: { source_id: 'doc_1' },
    };
    manager.query.mockResolvedValueOnce([
      { ...hit, candidateCount: 11 },
      { ...hit, text: 'below threshold', score: 0.34 },
    ]);
    await expect(release()).resolves.toBe(1);
    expect(manager.query.mock.calls[1][1]).toEqual([
      expect.any(String),
      '2',
      5,
      5000,
    ]);
    const artifact = storage.save.mock.calls[0][1];
    expect(artifact.rootExecutionId).toBe('root');
    expect(artifact.createdByEventId).toBe('finished');
    expect(JSON.parse(artifact.body.toString())).toEqual({
      candidateCount: 11,
      hits: [hit],
    });
    expect(candidate.inputArtifactRefs).toEqual([
      { role: RETRIEVAL_INPUT, artifactId: artifact.artifactId },
    ]);
    expect(candidate.status).toBe(ExecutionStepStatus.READY);
  });

  it('honors explicit overrides even when the threshold is zero', async () => {
    const { release, manager, storage } = fixture({
      limit: 3,
      score_threshold: 0,
    });
    manager.query.mockResolvedValueOnce([
      { text: 'match', score: 0, metadata: {}, candidateCount: 1 },
    ]);
    await release();
    expect(manager.query.mock.calls[1][1]).toEqual([
      expect.any(String),
      '2',
      3,
      5000,
    ]);
    expect(
      JSON.parse(storage.save.mock.calls[0][1].body.toString()).hits,
    ).toHaveLength(1);
  });

  it('keeps an empty selection as a valid frozen input', async () => {
    const { release, manager, storage } = fixture();
    manager.query.mockResolvedValueOnce([]);
    await release();
    expect(JSON.parse(storage.save.mock.calls[0][1].body.toString())).toEqual({
      candidateCount: 0,
      hits: [],
    });
  });

  it('never dispatches the answer with an invalid embedding', async () => {
    const { release, candidate, previous, storage } = fixture();
    previous.result.value.queryEmbedding = [];
    await expect(release()).rejects.toThrow('Invalid query embedding');
    expect(candidate.status).toBe(ExecutionStepStatus.BLOCKED);
    expect(storage.save).not.toHaveBeenCalled();
  });
});
