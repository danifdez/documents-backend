import { RelationshipService } from '../../../src/relationship/relationship.service';

describe('RelationshipService', () => {
  let executionService: { create: jest.Mock };
  let resourceService: {
    findOne: jest.Mock;
    findByProject: jest.Mock;
    getContentById: jest.Mock;
  };
  let entityService: { findOne: jest.Mock; findByResourceId: jest.Mock };
  let graphService: {
    queryByResource: jest.Mock;
    createRelationship: jest.Mock;
  };
  let service: RelationshipService;

  beforeEach(() => {
    executionService = { create: jest.fn() };
    resourceService = {
      findOne: jest.fn(),
      findByProject: jest.fn(),
      getContentById: jest.fn(),
    };
    entityService = { findOne: jest.fn(), findByResourceId: jest.fn() };
    graphService = {
      queryByResource: jest.fn(),
      createRelationship: jest.fn(),
    };
    service = new RelationshipService(
      executionService as any,
      resourceService as any,
      entityService as any,
      graphService as any,
    );
  });

  it('only queues non-empty sources with at least two confirmed entities', async () => {
    resourceService.findOne.mockResolvedValue({ id: 7 });
    resourceService.getContentById.mockResolvedValue('<p>Ada and Tom</p>');
    executionService.create.mockResolvedValue({ executionId: 'job-7' });
    const entities = [
      { id: 1, name: 'Ada' },
      { id: 2, name: 'Tom' },
    ];
    const extract = () => service.extractRelationships(7, 'user:1');
    for (const count of [0, 1]) {
      entityService.findByResourceId.mockResolvedValue(
        entities.slice(0, count),
      );
      await expect(extract()).rejects.toMatchObject({ status: 400 });
    }
    entityService.findByResourceId.mockResolvedValue(entities);
    resourceService.getContentById.mockResolvedValueOnce('<p> &nbsp; </p>');
    await expect(extract()).rejects.toMatchObject({ status: 400 });
    expect(executionService.create).not.toHaveBeenCalled();
    await expect(extract()).resolves.toEqual({ executionId: 'job-7' });
    expect(executionService.create).toHaveBeenCalledTimes(1);
    expect(graphService.createRelationship).not.toHaveBeenCalled();
  });

  it('rejects missing input before scheduling a relationship extraction', async () => {
    const extract = () => service.extractRelationships(7, 'user:1');
    await expect(extract()).rejects.toMatchObject({ status: 404 });
    resourceService.findOne.mockResolvedValue({ id: 7 });
    await expect(extract()).rejects.toMatchObject({ status: 400 });
    resourceService.getContentById.mockResolvedValue('One entity');
    entityService.findByResourceId.mockResolvedValue([{ id: 1 }]);
    await expect(extract()).rejects.toMatchObject({ status: 400 });
    expect(executionService.create).not.toHaveBeenCalled();
  });

  it('queries AGE directly without creating a Models execution', async () => {
    const graph = { entities: [], relationships: [] };
    graphService.queryByResource.mockResolvedValue(graph);

    await expect(service.queryByResource(7)).resolves.toEqual(graph);
    expect(graphService.queryByResource).toHaveBeenCalledWith(7);
    expect(executionService.create).not.toHaveBeenCalled();
  });

  it('derives graph scope from the resource instead of accepting projectId', async () => {
    entityService.findOne
      .mockResolvedValueOnce({
        id: 1,
        name: 'Ada',
        entityType: { name: 'PERSON' },
      })
      .mockResolvedValueOnce({
        id: 2,
        name: 'Engine',
        entityType: { name: 'PRODUCT' },
      });
    resourceService.findOne.mockResolvedValue({ project: { id: 3 } });
    graphService.createRelationship.mockResolvedValue(undefined);

    await expect(
      service.createRelationship({
        subjectId: 1,
        predicate: 'documented',
        objectId: 2,
        resourceId: 7,
      }),
    ).resolves.toEqual({ success: true });
    expect(graphService.createRelationship).toHaveBeenCalledWith(
      { id: 1, name: 'Ada', type: 'PERSON' },
      'documented',
      { id: 2, name: 'Engine', type: 'PRODUCT' },
      7,
      3,
    );
  });
});
