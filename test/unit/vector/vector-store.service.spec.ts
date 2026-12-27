import { VectorStoreService } from '../../../src/vector/vector-store.service';

describe('VectorStoreService', () => {
  const embedding = [1, ...Array(767).fill(0)];
  let manager: { query: jest.Mock };
  let dataSource: { query: jest.Mock; transaction: jest.Mock };
  let service: VectorStoreService;

  beforeEach(() => {
    manager = { query: jest.fn().mockResolvedValue([]) };
    dataSource = {
      query: jest.fn().mockResolvedValue([]),
      transaction: jest.fn(async (work) => work(manager)),
    };
    service = new VectorStoreService(dataSource as any);
  });

  it('ranks only scoped passages and filters empty or duplicate hits after ranking', async () => {
    const hit = { text: 'one', score: 0.8, metadata: { source_id: 'doc_1' } };
    dataSource.query.mockResolvedValue([
      hit,
      hit,
      { ...hit, text: ' ' },
      { ...hit, text: 'two', score: 0.79 },
    ]);
    await expect(
      service.searchWorkspace(embedding, 2, 10, 0.8),
    ).resolves.toEqual([hit]);
    const [sql, args] = dataSource.query.mock.calls[0];
    expect(sql).toContain('embedding <=> $1::vector');
    expect(sql).toContain('project_id IS NOT DISTINCT FROM $2');
    expect(sql).toContain('LIMIT $3');
    expect(sql).toContain('LEFT JOIN docs d');
    expect(sql).toContain(
      'd."projectId"::text IS NOT DISTINCT FROM h.project_id',
    );
    expect(args).toEqual([expect.any(String), '2', 10]);
    await service.searchWorkspace(embedding, undefined, 5);
    expect(dataSource.query.mock.calls[1][1][1]).toBeNull();
  });

  it('rejects invalid embeddings and limits before searching', async () => {
    for (const invalid of [
      undefined,
      [1],
      Array(768).fill(0),
      Array(768).fill(NaN),
    ]) {
      await expect(service.searchWorkspace(invalid, 2, 10)).rejects.toThrow(
        'Invalid query embedding',
      );
    }
    await expect(service.searchWorkspace(embedding, 2, 0)).rejects.toThrow(
      'Invalid search limit',
    );
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('reads stored candidates for index verification', async () => {
    dataSource.query.mockResolvedValue([
      {
        id: 'one',
        embedding: `[${embedding.join(',')}]`,
        payload: { text: 'A' },
      },
    ]);

    const candidates = await service.workspaceCandidates(2);

    expect(candidates[0].embedding).toHaveLength(768);
    expect(dataSource.query.mock.calls[0][0]).toContain(
      "source_type IN ('resource', 'doc', 'knowledge')",
    );
  });

  it('uses the same ranking for indexed files with the full owner identity', async () => {
    await service.searchIndexedFiles(embedding, 'agent', 42, 30, 0.2);
    const [sql, args] = dataSource.query.mock.calls[0];
    expect(sql).toContain('embedding <=> $1::vector');
    expect(sql).toContain('c.owner_tag = $2');
    expect(sql).toContain('f.owner_type');
    expect(args).toEqual([expect.any(String), 'agent:42', 30]);
    await expect(
      service.searchIndexedFiles(embedding, 'agent', 0, 10),
    ).rejects.toThrow('owner');
    await expect(service.searchWorkspace(embedding, 1, 1, NaN)).rejects.toThrow(
      'threshold',
    );
    await expect(service.searchWorkspace(embedding, 1, 21)).rejects.toThrow(
      'limit',
    );
  });

  it('rejects malformed model output before writing', async () => {
    await expect(
      service.replaceWorkspaceSourceVerified(
        'resource',
        'resource_7',
        null,
        [{ id: 'bad', embedding: [1], payload: {} }],
        manager as any,
      ),
    ).rejects.toThrow('768 finite values');
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('atomically replaces and verifies workspace vectors', async () => {
    manager.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ point_count: 1, matches: true }]);

    await expect(
      service.replaceWorkspaceSourceVerified(
        'knowledge',
        'knowledge_4',
        null,
        [
          {
            id: 'knowledge_4:1',
            embedding,
            payload: { text: 'Verified knowledge' },
          },
        ],
        manager as any,
      ),
    ).resolves.toEqual({
      pointCount: 1,
      pointIds: ['knowledge_4:1'],
    });

    expect(manager.query.mock.calls[2][0]).toContain(
      'SELECT * FROM actual EXCEPT SELECT * FROM expected',
    );
    expect(manager.query.mock.calls[2][1]).toEqual([
      'knowledge_4',
      'knowledge',
      null,
      expect.any(String),
    ]);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('atomically replaces and verifies vectors for an assistant folder', async () => {
    manager.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ point_count: 1, matches: true }]);

    await expect(
      service.replaceIndexedFileVerified(
        9,
        'assistant:2',
        [
          {
            id: 'indexed_file_9:1',
            embedding,
            payload: { text: 'Workspace context' },
          },
        ],
        manager as any,
      ),
    ).resolves.toEqual({
      pointCount: 1,
      pointIds: ['indexed_file_9:1'],
    });

    expect(manager.query.mock.calls[1][0]).toContain(
      'INSERT INTO indexed_file_chunks',
    );
    expect(manager.query.mock.calls[2][0]).toContain(
      'SELECT * FROM actual EXCEPT SELECT * FROM expected',
    );
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });
});
