import { AgeGraphService } from '../graph/age-graph.service';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, Repository } from 'typeorm';
import { EntityEntity, EntityAlias, EntityTranslation } from './entity.entity';
import { CreateEntityDto, UpdateEntityDto } from './dto/entity.dto';
import { EntityTypeService } from '../entity-type/entity-type.service';
import { ResourceService } from '../resource/resource.service';
import { DEFAULT_SEARCH_LIMIT } from '../common/constants';
import { globalSimilaritySearch } from '../common/global-search';

@Injectable()
export class EntityService {
  constructor(
    @InjectRepository(EntityEntity)
    private readonly repository: Repository<EntityEntity>,
    private readonly entityTypeService: EntityTypeService,
    private readonly resourceService: ResourceService,
    private readonly graph: AgeGraphService,
  ) {}

  async findAll(): Promise<EntityEntity[]> {
    return await this.repository.find({
      relations: { entityType: true },
      order: { name: 'ASC' },
    });
  }

  async findOne(id: number): Promise<EntityEntity | null> {
    return await this.repository.findOne({
      where: { id },
      relations: { entityType: true, resources: true },
    });
  }

  async findOneDetailed(id: number): Promise<any> {
    const entity = await this.repository.findOne({
      where: { id },
      relations: { entityType: true, projects: true },
    });

    if (!entity) return null;

    const [resources, knowledgeEntries] = await Promise.all([
      this.repository.query(
        `SELECT r.id, r.name, r.type, r.status,
                        p.id as "projectId", p.name as "projectName"
                 FROM resource_entities re
                 JOIN resources r ON r.id = re.resource_id
                 LEFT JOIN projects p ON p.id = r."projectId"
                 WHERE re.entity_id = $1
                 ORDER BY r.name ASC`,
        [id],
      ),
      this.repository.query(
        'SELECT id, title, summary FROM knowledge_entries ' +
          'WHERE entity_id = $1 ORDER BY updated_at DESC',
        [id],
      ),
    ]);

    return {
      ...entity,
      resources: resources.map((r: any) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        status: r.status,
        project: r.projectId ? { id: r.projectId, name: r.projectName } : null,
      })),
      knowledgeEntries: knowledgeEntries.map((k: any) => ({
        id: k.id,
        title: k.title,
        summary: k.summary,
      })),
    };
  }

  async findByName(name: string): Promise<EntityEntity | null> {
    return await this.repository.findOne({
      where: { name },
      relations: { entityType: true },
    });
  }

  async findByNameAndType(
    name: string,
    entityTypeId: number,
  ): Promise<EntityEntity | null> {
    return await this.repository.findOne({
      where: {
        name,
        entityType: { id: entityTypeId },
      },
      relations: { entityType: true },
    });
  }

  async findByNameTypeAndLocale(
    name: string,
    entityTypeId: number,
    locale: string,
  ): Promise<EntityEntity | null> {
    // Match the name, a translation for the locale, or an alias for the locale,
    // while always constraining the entity type. The OR branches must stay
    // grouped so they cannot bypass the type filter.
    const qb = this.repository
      .createQueryBuilder('entity')
      .leftJoinAndSelect('entity.entityType', 'entityType')
      .where('entityType.id = :entityTypeId', { entityTypeId })
      .andWhere(
        new Brackets((where) => {
          where
            .where('entity.name = :name', { name })
            .orWhere(`(entity.translations ->> :locale) = :name`, {
              locale,
              name,
            })
            .orWhere(
              `EXISTS (SELECT 1 FROM jsonb_array_elements(entity.aliases) ` +
                `AS alias_obj WHERE alias_obj->>'locale' = :locale ` +
                `AND alias_obj->>'value' = :name)`,
              { locale, name },
            );
        }),
      )
      .limit(1);

    const res = await qb.getOne();
    return res || null;
  }

  async globalSearch(searchTerm: string, projectId?: number): Promise<any[]> {
    return await globalSimilaritySearch(
      this.repository,
      searchTerm,
      projectId,
      {
        alias: 'e',
        select: ['e.id', 'e.name', 'e.description'],
        scoreColumn: 'e.name',
        searchColumns: ['e.name', 'e.description'],
        applyProjectFilter: (qb, projectId) => {
          if (projectId) {
            qb.innerJoin(
              'entity_projects',
              'ep',
              'ep.entity_id = e.id',
            ).andWhere('ep.project_id = :projectId', { projectId });
          }
        },
      },
    );
  }

  async searchByName(searchTerm: string): Promise<EntityEntity[]> {
    if (!searchTerm || searchTerm.trim().length === 0) {
      return [];
    }

    const trimmedTerm = searchTerm.trim();

    const results = await this.repository
      .createQueryBuilder('entity')
      .leftJoinAndSelect('entity.entityType', 'entityType')
      .where('LOWER(entity.name) LIKE LOWER(:searchTerm)', {
        searchTerm: `%${trimmedTerm}%`,
      })
      .orWhere(
        `EXISTS (
                    SELECT 1 FROM jsonb_array_elements(entity.aliases) AS alias_obj
                    WHERE LOWER(alias_obj->>'value') LIKE LOWER(:searchTerm)
                )`,
        {
          searchTerm: `%${trimmedTerm}%`,
        },
      )
      .orWhere(
        `EXISTS (
                    SELECT 1 FROM jsonb_each_text(entity.translations) AS trans(locale, name)
                    WHERE LOWER(trans.name) LIKE LOWER(:searchTerm)
                )`,
        {
          searchTerm: `%${trimmedTerm}%`,
        },
      )
      .orderBy('entity.name', 'ASC')
      .limit(DEFAULT_SEARCH_LIMIT)
      .getMany();

    return results;
  }

  async create(createEntityDto: CreateEntityDto): Promise<EntityEntity> {
    const entityType = await this.entityTypeService.findOne(
      createEntityDto.entityTypeId,
    );
    if (!entityType) {
      throw new NotFoundException(
        `EntityType with id ${createEntityDto.entityTypeId} not found`,
      );
    }

    const entity = this.repository.create({
      name: createEntityDto.name,
      description: createEntityDto.description,
      translations: createEntityDto.translations,
      aliases: createEntityDto.aliases,
      entityType,
      global: createEntityDto.global ?? false,
    });

    const savedEntity = await this.repository.save(entity);

    // If projectIds are provided, associate the entity with those projects
    if (createEntityDto.projectIds && createEntityDto.projectIds.length > 0) {
      await this.repository
        .createQueryBuilder()
        .insert()
        .into('entity_projects')
        .values(
          createEntityDto.projectIds.map((projectId) => ({
            entity_id: savedEntity.id,
            project_id: projectId,
          })),
        )
        .execute();
    }

    return savedEntity;
  }

  private applyOptionalEntityFields(
    entity: EntityEntity,
    updateEntityDto: UpdateEntityDto,
  ): void {
    if (updateEntityDto.name !== undefined) {
      entity.name = updateEntityDto.name;
    }

    if (updateEntityDto.description !== undefined) {
      entity.description = updateEntityDto.description;
    }

    if (updateEntityDto.translations !== undefined) {
      entity.translations = updateEntityDto.translations;
    }

    if (updateEntityDto.aliases !== undefined) {
      entity.aliases = updateEntityDto.aliases;
    }

    if (updateEntityDto.global !== undefined) {
      entity.global = updateEntityDto.global;
    }
  }

  async update(
    id: number,
    updateEntityDto: UpdateEntityDto,
  ): Promise<EntityEntity | null> {
    const existingEntity = await this.repository.findOne({
      where: { id },
      relations: { entityType: true },
    });

    if (!existingEntity) {
      return null;
    }

    if (
      updateEntityDto.entityTypeId &&
      updateEntityDto.entityTypeId !== existingEntity.entityType.id
    ) {
      const entityType = await this.entityTypeService.findOne(
        updateEntityDto.entityTypeId,
      );
      if (!entityType) {
        throw new NotFoundException(
          `EntityType with id ${updateEntityDto.entityTypeId} not found`,
        );
      }
      existingEntity.entityType = entityType;
    }

    this.applyOptionalEntityFields(existingEntity, updateEntityDto);

    const savedEntity = await this.repository.save(existingEntity);

    // Update project associations if projectIds are provided
    if (updateEntityDto.projectIds !== undefined) {
      // First, remove all existing project associations
      await this.repository
        .createQueryBuilder()
        .delete()
        .from('entity_projects')
        .where('entity_id = :entityId', { entityId: id })
        .execute();

      // Then, add new project associations
      if (updateEntityDto.projectIds.length > 0) {
        await this.repository
          .createQueryBuilder()
          .insert()
          .into('entity_projects')
          .values(
            updateEntityDto.projectIds.map((projectId) => ({
              entity_id: id,
              project_id: projectId,
            })),
          )
          .execute();
      }
    }

    return savedEntity;
  }

  async remove(id: number): Promise<void> {
    await this.repository.manager.transaction(async (manager) => {
      await this.graph.retireEntity(manager, id);
      await manager.getRepository(EntityEntity).delete({ id });
    });
  }

  merge(sourceEntityId: number, targetEntityId: number): Promise<EntityEntity> {
    if (sourceEntityId === targetEntityId) {
      return Promise.reject(
        new BadRequestException('Select two distinct entities'),
      );
    }
    function requireEntity(
      entity: EntityEntity | null | undefined,
      role: 'Source' | 'Target',
      id: number,
    ): EntityEntity {
      if (!entity) {
        throw new NotFoundException(`${role} entity with id ${id} not found`);
      }
      return entity;
    }

    return this.repository.manager.transaction(async (manager) => {
      const repository = manager.getRepository(EntityEntity);

      // Find both entities (don't load resources relation as it's the inverse side)
      const source = await repository.findOne({
        where: { id: sourceEntityId },
        relations: { entityType: true },
      });

      const target = await repository.findOne({
        where: { id: targetEntityId },
        relations: { entityType: true },
      });

      const sourceEntity = requireEntity(source, 'Source', sourceEntityId);
      const targetEntity = requireEntity(target, 'Target', targetEntityId);

      // Merge aliases with locale information
      const sourceAliases = sourceEntity.aliases || [];
      const targetAliases = targetEntity.aliases || [];

      // Create a map for easier duplicate checking
      const aliasMap = new Map<string, EntityAlias>();

      // Add target aliases first
      targetAliases.forEach((alias) => {
        const key = `${alias.locale}:${alias.value}`;
        aliasMap.set(key, alias);
      });

      // Add source entity name as alias (assuming default locale 'en' if not specified)
      const sourceNameAlias: EntityAlias = {
        locale: 'en',
        value: sourceEntity.name,
      };
      const sourceNameKey = `${sourceNameAlias.locale}:${sourceNameAlias.value}`;
      if (!aliasMap.has(sourceNameKey)) {
        aliasMap.set(sourceNameKey, sourceNameAlias);
      }

      // Add source aliases that aren't already present
      sourceAliases.forEach((alias) => {
        const key = `${alias.locale}:${alias.value}`;
        if (!aliasMap.has(key)) {
          aliasMap.set(key, alias);
        }
      });

      // Also add every translation from the source entity as an alias
      // (locale -> value). This ensures all translated names become searchable as aliases.
      const sourceTranslationsForAliases = sourceEntity.translations || {};
      Object.keys(sourceTranslationsForAliases).forEach((locale) => {
        const value = sourceTranslationsForAliases[locale];
        if (value && value.trim().length > 0) {
          const alias: EntityAlias = { locale, value };
          const key = `${alias.locale}:${alias.value}`;
          if (!aliasMap.has(key)) {
            aliasMap.set(key, alias);
          }
        }
      });

      // Merge translations
      const sourceTranslations: EntityTranslation =
        sourceEntity.translations ?? {};
      const targetTranslations = targetEntity.translations || {};
      const mergedTranslations: EntityTranslation = { ...targetTranslations };

      // Add source translations that don't conflict with target translations
      Object.keys(sourceTranslations).forEach((locale) => {
        if (!mergedTranslations[locale]) {
          mergedTranslations[locale] = sourceTranslations[locale];
        }
      });

      // Add all source translations as aliases as well
      // (e.g. { es: 'Nombre' } -> alias { locale: 'es', value: 'Nombre' })
      Object.entries(sourceTranslations).forEach(
        ([locale, translatedValue]) => {
          if (!translatedValue) return;
          const key = `${locale}:${translatedValue}`;
          if (!aliasMap.has(key)) {
            aliasMap.set(key, { locale, value: translatedValue });
          }
        },
      );

      // Also ensure that translations are represented in aliases for the target if missing
      // (so searching by translated name via aliases works consistently)
      const finalAliases = Array.from(aliasMap.values());
      Object.entries(mergedTranslations).forEach(([locale, value]) => {
        if (!value) return;
        const key = `${locale}:${value}`;
        if (!aliasMap.has(key)) {
          finalAliases.push({ locale, value });
          aliasMap.set(key, { locale, value });
        }
      });

      // Update target entity with merged data
      targetEntity.aliases = finalAliases.length > 0 ? finalAliases : null;
      targetEntity.translations =
        Object.keys(mergedTranslations).length > 0 ? mergedTranslations : null;
      await repository.save(targetEntity);

      // Move project memberships before the source entity is deleted.
      await manager.query(
        `INSERT INTO entity_projects (entity_id, project_id)
                 SELECT $1, project_id FROM entity_projects WHERE entity_id = $2
                 ON CONFLICT (entity_id, project_id) DO NOTHING`,
        [targetEntityId, sourceEntityId],
      );
      await manager.query('DELETE FROM entity_projects WHERE entity_id = $1', [
        sourceEntityId,
      ]);

      // Move all resource relationships from source to target
      // Update relationships that don't already exist for the target entity
      await manager.query(
        `UPDATE resource_entities
                 SET entity_id = $1
                 WHERE entity_id = $2
                 AND NOT EXISTS (
                     SELECT 1 FROM resource_entities re2
                     WHERE re2.resource_id = resource_entities.resource_id
                     AND re2.entity_id = $1
                 )`,
        [targetEntityId, sourceEntityId],
      );

      // Delete any remaining relationships for the source entity
      await manager.query(
        'DELETE FROM resource_entities WHERE entity_id = $1',
        [sourceEntityId],
      );

      // Re-point knowledge entries so they remain attached to the surviving entity.
      await manager.query(
        'UPDATE knowledge_entries SET entity_id = $1 WHERE entity_id = $2',
        [targetEntityId, sourceEntityId],
      );

      await this.graph.retireEntity(manager, sourceEntityId, {
        id: targetEntity.id,
        name: targetEntity.name,
        type: targetEntity.entityType?.name ?? 'UNKNOWN',
      });

      // Delete the source entity
      await repository.delete({ id: sourceEntityId });

      return targetEntity;
    });
  }

  findByResourceId(resourceId: number): Promise<EntityEntity[]> {
    return this.repository
      .createQueryBuilder('entity')
      .leftJoinAndSelect('entity.entityType', 'entityType')
      .innerJoin('resource_entities', 're', 're.entity_id = entity.id')
      .where('re.resource_id = :resourceId', { resourceId })
      .orderBy('entity.name', 'ASC')
      .getMany();
  }

  async findByResourceGroupedByScope(
    resourceId: number,
    searchTerm?: string,
  ): Promise<{
    document: EntityEntity[];
    project: EntityEntity[];
    global: EntityEntity[];
  }> {
    const resource = await this.resourceService.findOne(resourceId);
    if (!resource) {
      return { document: [], project: [], global: [] };
    }

    const projectId = resource.project?.id;

    // Single query that classifies entities by scope using subqueries
    // instead of N+1 individual queries per entity
    let query = this.repository
      .createQueryBuilder('entity')
      .leftJoinAndSelect('entity.entityType', 'entityType')
      .addSelect(
        `(
                SELECT COUNT(*) FROM resource_entities re_doc
                WHERE re_doc.entity_id = entity.id AND re_doc.resource_id = :resourceId
            )`,
        'in_document_count',
      )
      .setParameter('resourceId', resourceId);

    if (projectId) {
      query = query
        .addSelect(
          `(
                SELECT COUNT(*) FROM resource_entities re_proj
                JOIN resources r_proj ON r_proj.id = re_proj.resource_id
                WHERE re_proj.entity_id = entity.id AND r_proj."projectId" = :projectId
            )`,
          'in_project_count',
        )
        .setParameter('projectId', projectId);
    }

    query = query.addSelect(
      `(
            SELECT COUNT(*) FROM resource_entities re_any
            WHERE re_any.entity_id = entity.id
        )`,
      'total_resource_count',
    );

    if (searchTerm && searchTerm.trim().length > 0) {
      const trimmedTerm = searchTerm.trim();
      query = query.where(
        '(LOWER(entity.name) LIKE LOWER(:searchTerm) OR ' +
          'EXISTS (SELECT 1 FROM jsonb_array_elements(entity.aliases) ' +
          "AS alias_obj WHERE LOWER(alias_obj->>'value') " +
          'LIKE LOWER(:searchTerm)) OR ' +
          'EXISTS (SELECT 1 FROM jsonb_each_text(entity.translations) ' +
          'AS trans(locale, name) WHERE LOWER(trans.name) ' +
          'LIKE LOWER(:searchTerm)))',
        { searchTerm: `%${trimmedTerm}%` },
      );
    }

    const rawResults = await query
      .orderBy('entity.name', 'ASC')
      .getRawAndEntities();

    return this.classifyEntitiesByScope(rawResults, projectId);
  }

  private parseCount(value: unknown): number {
    return Number.parseInt(String(value), 10) || 0;
  }

  private classifyEntitiesByScope(
    rawResults: { entities: EntityEntity[]; raw: Record<string, unknown>[] },
    projectId?: number,
  ): {
    document: EntityEntity[];
    project: EntityEntity[];
    global: EntityEntity[];
  } {
    const document: EntityEntity[] = [];
    const project: EntityEntity[] = [];
    const global: EntityEntity[] = [];

    rawResults.entities.forEach((entity, index) => {
      const raw = rawResults.raw[index];

      const inDocumentCount = this.parseCount(raw.in_document_count);
      const inProjectCount = projectId
        ? this.parseCount(raw.in_project_count)
        : 0;
      const totalCount = this.parseCount(raw.total_resource_count);

      if (inDocumentCount > 0) {
        document.push(entity);
        return;
      }

      if (projectId && inProjectCount > 0) {
        project.push(entity);
        return;
      }

      if (totalCount === 0) {
        global.push(entity);
      }
    });

    return { document, project, global };
  }

  async findOrCreate(
    name: string,
    entityTypeName: string,
    aliases?: EntityAlias[],
  ): Promise<EntityEntity> {
    // First try to find by name and type
    const entityType = await this.entityTypeService.findByName(entityTypeName);
    if (!entityType) {
      throw new NotFoundException(`EntityType '${entityTypeName}' not found`);
    }

    let entity = await this.findByNameAndType(name, entityType.id);

    if (!entity) {
      entity = await this.create({
        name,
        entityTypeId: entityType.id,
        aliases,
      });
    }

    return entity;
  }

  async addProjectToEntity(entityId: number, projectId: number): Promise<void> {
    // Check if relation already exists
    const existing = await this.repository
      .createQueryBuilder()
      .select('1')
      .from('entity_projects', 'ep')
      .where('ep.entity_id = :entityId', { entityId })
      .andWhere('ep.project_id = :projectId', { projectId })
      .getRawOne();

    if (!existing) {
      await this.repository
        .createQueryBuilder()
        .insert()
        .into('entity_projects')
        .values({
          entity_id: entityId,
          project_id: projectId,
        })
        .execute();
    }
  }
}
