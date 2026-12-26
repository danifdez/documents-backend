import { forEachSequential } from '../utils/for-each-sequential';
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, QueryRunner } from 'typeorm';
import { isDeepStrictEqual } from 'node:util';
import { canonicalDomainHash } from '../execution/execution-canonical';

const GRAPH_NAME = 'documents';

interface GraphQueryTarget {
  query(query: string, parameters?: unknown[]): Promise<any>;
}

export interface GraphEntity {
  id: number | string;
  name: string;
  type: string;
}

export interface GraphRelationship {
  source: number | string;
  target: number | string;
  predicate: string;
  confidence: number;
  resource_id?: number;
}

export interface RelationshipGraph {
  entities: GraphEntity[];
  relationships: GraphRelationship[];
}

export interface RelationshipEntityInput {
  id: number;
  name: string;
  type: string;
}

export interface ExtractedRelationshipInput {
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  context?: string;
}

@Injectable()
export class AgeGraphService {
  constructor(private readonly dataSource: DataSource) {}

  async queryAll(limit = 500): Promise<RelationshipGraph> {
    return this.queryTriples('MATCH (s:Entity)-[r:REL]->(o:Entity)', {}, limit);
  }

  async queryByResource(
    resourceId: number,
    limit = 100,
  ): Promise<RelationshipGraph> {
    return this.queryTriples(
      'MATCH (s:Entity)-[r:REL {resource_id: $resource_id}]->(o:Entity)',
      { resource_id: resourceId },
      limit,
    );
  }

  async queryByProject(
    projectId: number,
    resourceIds?: number[],
    limit = 200,
  ): Promise<RelationshipGraph> {
    const resourceFilter = resourceIds?.length
      ? ' AND r.resource_id IN $resource_ids'
      : '';
    return this.queryTriples(
      `MATCH (s:Entity)-[r:REL]->(o:Entity) WHERE r.project_id = $project_id${resourceFilter}`,
      {
        project_id: projectId,
        ...(resourceIds?.length ? { resource_ids: resourceIds } : {}),
      },
      limit,
    );
  }

  async queryNeighborhood(
    entityNames: string[],
    projectId?: number,
    depth = 2,
    limit = 50,
  ): Promise<RelationshipGraph> {
    if (!entityNames.length) return { entities: [], relationships: [] };
    const safeDepth = Math.max(1, Math.min(Math.trunc(depth), 5));
    const safeLimit = this.safeLimit(limit, 50);
    const runner = await this.connect();
    try {
      const relationshipPattern =
        projectId == null
          ? `:REL*1..${safeDepth}`
          : `:REL*1..${safeDepth} {project_id: $project_id}`;
      const rows = await this.cypher(
        runner,
        `MATCH p = (seed:Entity)-[${relationshipPattern}]-(other:Entity) ` +
          'WHERE seed.name IN $names ' +
          'UNWIND relationships(p) AS r ' +
          'WITH startNode(r) AS s, r, endNode(r) AS o ' +
          'RETURN DISTINCT s.name AS source, r.predicate AS predicate, ' +
          `o.name AS target, r.confidence AS confidence LIMIT ${safeLimit}`,
        {
          names: entityNames,
          ...(projectId == null ? {} : { project_id: projectId }),
        },
        'source agtype, predicate agtype, target agtype, confidence agtype',
      );
      const entities = new Map<string, GraphEntity>();
      const relationships = rows.map((row) => {
        const source = this.ageText(row.source);
        const target = this.ageText(row.target);
        entities.set(source, { id: source, name: source, type: '' });
        entities.set(target, { id: target, name: target, type: '' });
        return {
          source,
          target,
          predicate: this.ageText(row.predicate),
          confidence: Number(this.ageValue(row.confidence) ?? 1),
        };
      });
      return { entities: [...entities.values()], relationships };
    } finally {
      await runner.release();
    }
  }

  async queryNeighborhoodForText(
    text: string,
    projectId?: number,
  ): Promise<RelationshipGraph> {
    const normalized = text.trim().toLocaleLowerCase();
    if (!normalized || projectId == null) {
      return { entities: [], relationships: [] };
    }
    const runner = await this.connect();
    let names: string[];
    try {
      const rows = await this.cypher(
        runner,
        'MATCH (e:Entity) RETURN DISTINCT e.name AS name ORDER BY e.name LIMIT 1000',
        {},
        'name agtype',
      );
      names = rows
        .map((row) => this.ageText(row.name).trim())
        .filter((name) => name.length >= 2)
        .filter((name) => normalized.includes(name.toLocaleLowerCase()))
        .slice(0, 20);
    } finally {
      await runner.release();
    }
    return this.queryNeighborhood(names, projectId);
  }

  async createRelationship(
    subject: RelationshipEntityInput,
    predicate: string,
    object: RelationshipEntityInput,
    resourceId: number,
    projectId?: number,
  ): Promise<void> {
    await this.write(async (runner) => {
      await this.upsertEntity(runner, subject);
      await this.upsertEntity(runner, object);
      await this.upsertRelationship(runner, {
        subject_id: subject.id,
        predicate,
        object_id: object.id,
        resource_id: resourceId,
        project_id: projectId ?? null,
        confidence: 1,
        context: '',
      });
    });
  }

  async updateRelationship(
    subjectId: number,
    predicate: string,
    objectId: number,
    newPredicate: string,
    resourceId: number,
  ): Promise<void> {
    await this.write((runner) =>
      this.exec(
        runner,
        'MATCH (s:Entity {entity_id: $subject_id})' +
          '-[r:REL {predicate: $predicate, resource_id: $resource_id}]->' +
          '(o:Entity {entity_id: $object_id}) SET r.predicate = $new_predicate',
        {
          subject_id: subjectId,
          predicate,
          object_id: objectId,
          new_predicate: newPredicate,
          resource_id: resourceId,
        },
      ),
    );
  }

  async deleteRelationship(
    subjectId: number,
    predicate: string,
    objectId: number,
    resourceId: number,
  ): Promise<void> {
    await this.write((runner) =>
      this.exec(
        runner,
        'MATCH (s:Entity {entity_id: $subject_id})' +
          '-[r:REL {predicate: $predicate, resource_id: $resource_id}]->' +
          '(o:Entity {entity_id: $object_id}) DELETE r',
        {
          subject_id: subjectId,
          predicate,
          object_id: objectId,
          resource_id: resourceId,
        },
      ),
    );
  }

  // Keep the relational records and AGE on the same connection and transaction.
  async retireEntity(
    manager: EntityManager,
    sourceId: number,
    target?: RelationshipEntityInput,
  ): Promise<void> {
    await manager.query("LOAD 'age'");
    await manager.query('SET LOCAL search_path = ag_catalog, "$user", public');
    const params = { source: sourceId, target: target?.id ?? sourceId };
    if (target) {
      const rows = await this.cypher(
        manager,
        'MATCH (s:Entity)-[r:REL]->(o:Entity) ' +
          'WHERE s.entity_id = $source OR o.entity_id = $source ' +
          'OR s.entity_id = $target OR o.entity_id = $target ' +
          'RETURN s.entity_id, o.entity_id, r.predicate, r.resource_id, ' +
          'r.project_id, r.confidence, r.context',
        params,
        'subject_id agtype, object_id agtype, predicate agtype, resource_id agtype, ' +
          'project_id agtype, confidence agtype, context agtype',
      );
      const edges = rows.map((row) => ({
        subject_id: Number(this.ageValue(row.subject_id)),
        object_id: Number(this.ageValue(row.object_id)),
        predicate: this.ageText(row.predicate),
        resource_id: Number(this.ageValue(row.resource_id)),
        project_id:
          this.ageValue(row.project_id) == null
            ? null
            : Number(this.ageValue(row.project_id)),
        confidence: Number(this.ageValue(row.confidence)),
        context: this.ageText(row.context),
      }));
      const key = (edge: (typeof edges)[number]) =>
        JSON.stringify([
          edge.subject_id,
          edge.object_id,
          edge.predicate,
          edge.resource_id,
        ]);
      const retained = new Set(edges.map(key));
      const moved = edges.filter(
        (e) => e.subject_id === sourceId || e.object_id === sourceId,
      );
      if (moved.length) await this.upsertEntity(manager, target);
      for (const edge of moved) {
        if (edge.subject_id === sourceId) edge.subject_id = target.id;
        if (edge.object_id === sourceId) edge.object_id = target.id;
        if (edge.subject_id === edge.object_id || retained.has(key(edge)))
          continue;
        await this.upsertRelationship(manager, edge);
        retained.add(key(edge));
      }
    }
    await this.exec(
      manager,
      'MATCH (e:Entity {entity_id: $source}) DETACH DELETE e',
      params,
    );
  }

  async deleteByResource(resourceId: number): Promise<void> {
    await this.write((runner) =>
      this.exec(
        runner,
        'MATCH ()-[r:REL {resource_id: $resource_id}]->() DELETE r',
        { resource_id: resourceId },
      ),
    );
  }

  async replaceExtractedRelationshipsVerified(
    resourceId: number,
    projectId: number | null,
    entityInputs: RelationshipEntityInput[],
    relationships: ExtractedRelationshipInput[],
    manager: EntityManager,
  ): Promise<{ relationshipCount: number; relationshipsHash: string }> {
    await manager.query("LOAD 'age'");
    await manager.query('SET search_path = ag_catalog, "$user", public');
    await this.replaceExtractedRelationshipsWithTarget(
      manager,
      resourceId,
      projectId,
      entityInputs,
      relationships,
    );
    const rows = await this.cypher(
      manager,
      `MATCH (s:Entity)-[r:REL {resource_id: $resource_id}]->(o:Entity)
       RETURN s.entity_id AS subject_id, s.name AS subject,
              s.entity_type AS subject_type, r.predicate AS predicate,
              r.confidence AS confidence, r.context AS context,
              r.project_id AS project_id, o.entity_id AS object_id,
              o.name AS object, o.entity_type AS object_type`,
      { resource_id: resourceId },
      'subject_id agtype, subject agtype, subject_type agtype, ' +
        'predicate agtype, confidence agtype, context agtype, ' +
        'project_id agtype, object_id agtype, object agtype, ' +
        'object_type agtype',
    );
    const entities = new Map(
      entityInputs.map((entity) => [entity.name, entity] as const),
    );
    const expected = relationships
      .map((relationship) => {
        const subject = entities.get(relationship.subject)!;
        const object = entities.get(relationship.object)!;
        return {
          subject_id: subject.id,
          subject: subject.name,
          subject_type: subject.type,
          predicate: relationship.predicate,
          confidence: relationship.confidence,
          context: relationship.context ?? '',
          project_id: projectId,
          object_id: object.id,
          object: object.name,
          object_type: object.type,
        };
      })
      .sort((left, right) =>
        this.relationshipKey(left).localeCompare(this.relationshipKey(right)),
      );
    const observed = rows
      .map((row) => ({
        subject_id: Number(this.ageValue(row.subject_id)),
        subject: this.ageText(row.subject),
        subject_type: this.ageText(row.subject_type),
        predicate: this.ageText(row.predicate),
        confidence: Number(this.ageValue(row.confidence)),
        context: this.ageText(row.context),
        project_id:
          this.ageValue(row.project_id) == null
            ? null
            : Number(this.ageValue(row.project_id)),
        object_id: Number(this.ageValue(row.object_id)),
        object: this.ageText(row.object),
        object_type: this.ageText(row.object_type),
      }))
      .sort((left, right) =>
        this.relationshipKey(left).localeCompare(this.relationshipKey(right)),
      );
    if (!isDeepStrictEqual(observed, expected)) {
      throw new Error('relationship_graph_effect_not_verified');
    }
    return {
      relationshipCount: observed.length,
      relationshipsHash: canonicalDomainHash(observed),
    };
  }

  private async replaceExtractedRelationshipsWithTarget(
    target: GraphQueryTarget,
    resourceId: number,
    projectId: number | null,
    entityInputs: RelationshipEntityInput[],
    relationships: ExtractedRelationshipInput[],
  ): Promise<void> {
    const entities = new Map(
      entityInputs.map((entity) => [entity.name, entity] as const),
    );
    await this.exec(
      target,
      'MATCH ()-[r:REL {resource_id: $resource_id}]->() DELETE r',
      { resource_id: resourceId },
    );
    const referencedNames = new Set(
      relationships.flatMap((relationship) => [
        relationship.subject,
        relationship.object,
      ]),
    );
    await forEachSequential(referencedNames, async (name) => {
      const entity = entities.get(name);
      if (!entity) throw new Error(`Unknown relationship entity: ${name}`);
      await this.upsertEntity(target, entity);
    });
    await forEachSequential(relationships, async (relationship) => {
      const subject = entities.get(relationship.subject);
      const object = entities.get(relationship.object);
      if (!subject || !object) {
        throw new Error('Relationship endpoints must reference known entities');
      }
      await this.upsertRelationship(target, {
        subject_id: subject.id,
        predicate: relationship.predicate,
        object_id: object.id,
        resource_id: resourceId,
        project_id: projectId ?? null,
        confidence: relationship.confidence,
        context: relationship.context ?? '',
      });
    });
  }

  private async queryTriples(
    match: string,
    params: Record<string, unknown>,
    limit: number,
  ): Promise<RelationshipGraph> {
    const safeLimit = this.safeLimit(limit, 200);
    const runner = await this.connect();
    try {
      const rows = await this.cypher(
        runner,
        `${match} RETURN s.entity_id AS source_id, s.name AS source_name, ` +
          's.entity_type AS source_type, r.predicate AS predicate, ' +
          'r.confidence AS confidence, r.resource_id AS resource_id, ' +
          'o.entity_id AS target_id, o.name AS target_name, ' +
          `o.entity_type AS target_type LIMIT ${safeLimit}`,
        params,
        'source_id agtype, source_name agtype, source_type agtype, ' +
          'predicate agtype, confidence agtype, resource_id agtype, ' +
          'target_id agtype, target_name agtype, target_type agtype',
      );
      const entities = new Map<number | string, GraphEntity>();
      const relationships: GraphRelationship[] = [];
      for (const row of rows) {
        const source = this.ageValue(row.source_id) as number | string;
        const target = this.ageValue(row.target_id) as number | string;
        entities.set(source, {
          id: source,
          name: this.ageText(row.source_name),
          type: this.ageText(row.source_type),
        });
        entities.set(target, {
          id: target,
          name: this.ageText(row.target_name),
          type: this.ageText(row.target_type),
        });
        relationships.push({
          source,
          target,
          predicate: this.ageText(row.predicate),
          confidence: Number(this.ageValue(row.confidence) ?? 1),
          resource_id: Number(this.ageValue(row.resource_id)),
        });
      }
      return { entities: [...entities.values()], relationships };
    } finally {
      await runner.release();
    }
  }

  private async upsertEntity(
    runner: GraphQueryTarget,
    entity: RelationshipEntityInput,
  ): Promise<void> {
    await this.exec(
      runner,
      'MERGE (e:Entity {entity_id: $entity_id}) ' +
        'SET e.name = $name, e.entity_type = $entity_type ' +
        'REMOVE e.project_id, e.resource_id',
      {
        entity_id: entity.id,
        name: entity.name,
        entity_type: entity.type,
      },
    );
  }

  private async upsertRelationship(
    runner: GraphQueryTarget,
    params: {
      subject_id: number;
      predicate: string;
      object_id: number;
      resource_id: number;
      project_id: number | null;
      confidence: number;
      context: string;
    },
  ): Promise<void> {
    await this.exec(
      runner,
      'MATCH (s:Entity {entity_id: $subject_id}) ' +
        'MATCH (o:Entity {entity_id: $object_id}) ' +
        'MERGE (s)-[r:REL {predicate: $predicate, resource_id: $resource_id}]->(o) ' +
        'SET r.project_id = $project_id, r.confidence = $confidence, r.context = $context',
      params,
    );
  }

  private async write(
    work: (runner: QueryRunner) => Promise<void>,
  ): Promise<void> {
    const runner = await this.connect();
    await runner.startTransaction();
    try {
      await work(runner);
      await runner.commitTransaction();
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  private async connect(): Promise<QueryRunner> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.query("LOAD 'age'");
      await runner.query('SET search_path = ag_catalog, "$user", public');
      return runner;
    } catch (error) {
      await runner.release();
      throw error;
    }
  }

  private async exec(
    runner: GraphQueryTarget,
    body: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    await this.cypher(runner, `${body} RETURN 1`, params, 'ok agtype');
  }

  private cypher(
    runner: GraphQueryTarget,
    body: string,
    params: Record<string, unknown>,
    columns: string,
  ): Promise<Record<string, unknown>[]> {
    const query =
      `SELECT * FROM ag_catalog.cypher('${GRAPH_NAME}', ` +
      `$$ ${body} $$, $1::ag_catalog.agtype) AS (${columns})`;
    return runner.query(query, [JSON.stringify(params)]);
  }

  private ageValue(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }

  private ageText(value: unknown): string {
    const scalar = this.ageValue(value);
    if (typeof scalar === 'string') return scalar;
    if (typeof scalar === 'number' || typeof scalar === 'boolean') {
      return scalar.toString();
    }
    return '';
  }

  private safeLimit(value: number, fallback: number): number {
    if (!Number.isFinite(value)) return fallback;
    return Math.max(1, Math.min(Math.trunc(value), 1_000));
  }

  private relationshipKey(value: {
    subject_id: number;
    predicate: string;
    object_id: number;
  }): string {
    return `${value.subject_id}:${value.predicate}:${value.object_id}`;
  }
}
