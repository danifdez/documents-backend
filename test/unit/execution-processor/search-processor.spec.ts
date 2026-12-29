import { SearchProcessor } from '../../../src/execution-processor/processors/search-processor';
import type { VectorStoreService } from '../../../src/vector/vector-store.service';
import type { ExecutionEntity } from '../../../src/execution/execution.entity';

describe('SearchProcessor', () => {
  const results = [{ text: 'passage', score: 0.85, metadata: {} }];
  const payload = {
    query: 'question',
    limit: 10,
    projectId: 7,
    requestId: 'ref',
  };

  it('publishes and persists the ranked hits without the query embedding', async () => {
    const searchWorkspace = jest.fn().mockResolvedValue(results);
    const processor = new SearchProcessor({
      searchWorkspace,
    } as unknown as VectorStoreService);
    const result = await processor.process({
      payload,
      result: { queryEmbedding: [1] },
    } as unknown as ExecutionEntity);
    expect(searchWorkspace).toHaveBeenCalledWith([1], 7, 10, undefined);
    expect(result.finalResult).toEqual({ results });
    expect(result.publication).toEqual({
      socketEvent: 'searchResponse',
      payload: { results, requestId: 'ref' },
    });
  });

  it('keeps empty groups, duplicate queries and per-query scope in order', async () => {
    const searchWorkspace = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue(results);
    const processor = new SearchProcessor({
      searchWorkspace,
    } as unknown as VectorStoreService);
    const output = await processor.process({
      payload: {
        ...payload,
        query: ['one', 'two', 'two'],
        score_threshold: 0.4,
      },
      result: { queryEmbeddings: [[1], [2], [2]] },
    } as unknown as ExecutionEntity);
    expect(searchWorkspace.mock.calls).toEqual([
      [[1], 7, 10, 0.4],
      [[2], 7, 10, 0.4],
      [[2], 7, 10, 0.4],
    ]);
    const groups = [[], results, results];
    expect(output.finalResult).toEqual({ results: groups });
    expect(output.publication?.payload).toEqual({
      results: groups,
      requestId: 'ref',
    });
  });

  it('rejects a partial batch before retrieval', async () => {
    const processor = new SearchProcessor({} as VectorStoreService);
    await expect(
      processor.process({
        payload: { ...payload, query: ['one', 'two'] },
        result: { queryEmbeddings: [[1]] },
      } as unknown as ExecutionEntity),
    ).rejects.toThrow('one embedding per query');
  });

  it('preserves frozen results of jobs already in flight', async () => {
    const processor = new SearchProcessor({} as VectorStoreService);
    const result = await processor.process({
      payload,
      result: { results },
    } as unknown as ExecutionEntity);
    expect(result.finalResult).toEqual({ results });
  });
});
