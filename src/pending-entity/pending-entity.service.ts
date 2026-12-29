import { forEachSequential } from '../utils/for-each-sequential';
import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Not, Repository } from 'typeorm';
import {
  PendingEntityEntity,
  EntityAlias,
  EntityScope,
  EntityTranslation,
} from './pending-entity.entity';
import { EntityService } from '../entity/entity.service';
import { ResourceService } from '../resource/resource.service';
import { ResourceEntity } from '../resource/resource.entity';
import { ExecutionService } from '../execution/execution.service';
import { ExecutionPriority } from '../execution/execution-priority.enum';
import { readFeaturesFromEnv } from '../common/feature-flags';
import { extractTextFromHtml } from '../utils/text';
// eslint-disable-next-line max-len
import { buildRelationshipExtractionWorkflowSteps } from '../model/relationship-extraction-workflow';
import { buildTranslateWorkflowSteps } from '../model/translate-workflow';

export interface CreatePendingEntityDto {
  resourceId: number;
  name: string;
  description?: string;
  entityTypeId?: number;
  aliases?: EntityAlias[];
  scope?: EntityScope;
  translations?: EntityTranslation;
  contextSelection?: {
    text: string;
    startOffset?: number;
    endOffset?: number;
    source?: 'content' | 'translation';
  };
}

export interface UpdatePendingEntityDto {
  name?: string;
  description?: string;
  entityTypeId?: number;
  aliases?: EntityAlias[];
  scope?: EntityScope;
  translations?: EntityTranslation;
}

@Injectable()
export class PendingEntityService {
  constructor(
    @InjectRepository(PendingEntityEntity)
    private readonly repository: Repository<PendingEntityEntity>,
    private readonly entityService: EntityService,
    private readonly resourceService: ResourceService,
    private readonly executionService: ExecutionService,
  ) {}

  async findAll(): Promise<PendingEntityEntity[]> {
    return await this.repository.find({
      relations: { entityType: true, resource: true },
      order: { createdAt: 'DESC' },
    });
  }

  async findByResourceId(
    resourceId: number,
  ): Promise<(PendingEntityEntity & { isConfirmed?: boolean })[]> {
    const pendingEntities = await this.repository.find({
      where: { resourceId },
      relations: { entityType: true },
      order: { name: 'ASC' },
    });

    // Check if each pending entity already exists as a confirmed entity
    const entitiesWithStatus = await Promise.all(
      pendingEntities.map(async (pending) => {
        if (!pending.entityType) {
          return { ...pending, isConfirmed: false };
        }

        // Check if entity exists with same name, type and language (if language present)
        let existingEntity = null;
        if (pending.language) {
          if ((this.entityService as any).findByNameTypeAndLocale) {
            existingEntity = await (
              this.entityService as any
            ).findByNameTypeAndLocale(
              pending.name,
              pending.entityType.id,
              pending.language,
            );
          }
        }

        if (!existingEntity) {
          existingEntity = await this.entityService.findByNameAndType(
            pending.name,
            pending.entityType.id,
          );
        }

        return {
          ...pending,
          isConfirmed: !!existingEntity,
        };
      }),
    );

    return entitiesWithStatus;
  }

  async findOne(id: number): Promise<PendingEntityEntity | null> {
    return await this.repository.findOne({
      where: { id },
      relations: { entityType: true, resource: true },
    });
  }

  async create(dto: CreatePendingEntityDto): Promise<PendingEntityEntity> {
    // Resolve resource to obtain language
    const resource = await this.resourceService.findOne(dto.resourceId);

    const partial: Partial<PendingEntityEntity> = {
      resource: { id: dto.resourceId } as any,
      name: dto.name,
      aliases: dto.aliases || null,
      scope: dto.scope || 'document',
      entityType: dto.entityTypeId ? ({ id: dto.entityTypeId } as any) : null,
      language: resource ? resource.language : null,
      translations: dto.translations || null,
    };

    const pendingEntity = this.repository.create(partial as any);
    return await this.repository.save(pendingEntity as any);
  }

  async update(
    id: number,
    dto: UpdatePendingEntityDto,
  ): Promise<PendingEntityEntity | null> {
    const existing = await this.repository.findOneBy({ id });
    if (!existing) return null;

    if (dto.name !== undefined) existing.name = dto.name;
    if (dto.aliases !== undefined) existing.aliases = dto.aliases;
    if (dto.scope !== undefined) existing.scope = dto.scope;
    if (dto.translations !== undefined)
      existing.translations = dto.translations;
    if (dto.entityTypeId !== undefined) {
      existing.entityType = dto.entityTypeId
        ? ({ id: dto.entityTypeId } as any)
        : null;
    }

    return await this.repository.save(existing);
  }

  async remove(id: number): Promise<PendingEntityEntity | null> {
    const entity = await this.repository.findOneBy({ id });
    if (!entity) return null;
    await this.repository.remove(entity);
    return entity;
  }

  private resolveProjectId(resource: ResourceEntity): number {
    return typeof resource.project === 'object'
      ? resource.project.id
      : resource.project;
  }

  private async materializePendingEntity(
    pending: PendingEntityEntity,
    resource: ResourceEntity,
  ): Promise<void> {
    const allAliases = pending.aliases || [];

    // Find existing entity or create new one
    let entity = await this.entityService.findByNameAndType(
      pending.name,
      pending.entityType.id,
    );

    if (!entity) {
      entity = await this.entityService.create(
        this.buildPendingEntityCreateDto(pending, resource, allAliases),
      );
    } else {
      // Entity exists, update scope if needed
      if (pending.scope === 'global' && !entity.global) {
        await this.entityService.update(entity.id, { global: true });
        entity.global = true;
      }

      // If scope is project, ensure entity-project relation exists
      if (pending.scope === 'project' && resource.project) {
        await this.entityService.addProjectToEntity(
          entity.id,
          this.resolveProjectId(resource),
        );
      }
    }

    // Always link entity to resource (creates resource_entities relation)
    await this.resourceService.addEntityToResource(pending.resourceId, entity);

    // Remove the pending entity from database
    await this.repository.remove(pending);
  }

  private buildPendingEntityCreateDto(
    pending: PendingEntityEntity,
    resource: ResourceEntity,
    allAliases: NonNullable<PendingEntityEntity['aliases']>,
  ): any {
    const createDto: any = {
      name: pending.name,
      entityTypeId: pending.entityType.id,
      aliases: allAliases.length > 0 ? allAliases : undefined,
    };

    if (pending.scope === 'global') {
      createDto.global = true;
    }

    if (pending.scope === 'project' && resource.project) {
      createDto.projectIds = [this.resolveProjectId(resource)];
    }

    return createDto;
  }

  async confirmEntities(
    resourceId: number,
  ): Promise<{ confirmed: number; errors: string[] }> {
    const allPendingEntities = await this.findByResourceId(resourceId);

    // Filter only entities that are not merged
    const pendingEntities = allPendingEntities.filter(
      (e) => e.status !== 'merged',
    );

    let confirmed = 0;
    const errors: string[] = [];

    // Get the resource to check language and working content
    const resource = await this.resourceService.findOne(resourceId);
    if (!resource) {
      throw new NotFoundException(`Resource with id ${resourceId} not found`);
    }

    await forEachSequential(pendingEntities, async (pending) => {
      try {
        const entityTypeName = pending.entityType?.name;
        if (!entityTypeName) {
          throw new Error(`Entity type is required for "${pending.name}"`);
        }

        await this.materializePendingEntity(pending, resource);
        confirmed++;
      } catch (error) {
        errors.push(
          `Failed to confirm entity "${pending.name}": ${error.message}`,
        );
      }
    });

    // Never mark the resource confirmed or enqueue a new ingest when nothing
    // was actually confirmed. Otherwise a failed batch would leave the
    // resource in a confirmed state with no entities behind it.
    if (confirmed === 0) {
      return { confirmed, errors };
    }

    errors.push(
      ...(await this.finalizeResourceConfirmation(resourceId, resource)),
    );

    return { confirmed, errors };
  }

  /**
   * Marks a resource as confirmed and schedules the post-confirmation work.
   * Shared by bulk and single-entity confirmation so both paths stay aligned.
   */
  private async finalizeResourceConfirmation(
    resourceId: number,
    resource: ResourceEntity,
  ): Promise<string[]> {
    const errors: string[] = [];

    // Content is ingested as-is (original language, multilingual embedding):
    // aliases are recorded on the entity but no longer substituted into the
    // indexed text.
    await this.resourceService.update(resourceId, { status: 'confirmed' });

    const projectId =
      (resource.project && (resource.project as any).id) ||
      (resource as any).projectId ||
      null;
    const content = await this.resourceService.getContentById(resourceId);
    await this.executionService.create(
      'ingest-content',
      ExecutionPriority.NORMAL,
      {
        resourceId,
        projectId,
        content,
      },
    );

    // Trigger relationship extraction if feature enabled
    const features = readFeaturesFromEnv();
    if (features.relationships) {
      try {
        const allEntities =
          await this.entityService.findByResourceId(resourceId);
        if (allEntities.length >= 2) {
          const relContent =
            content || (await this.resourceService.getContentById(resourceId));
          if (!relContent) {
            throw new Error('Relationship extraction content is empty');
          }
          const workflowEntities = allEntities.map((entity) => ({
            id: entity.id,
            name: entity.name,
            type: entity.entityType?.name || 'UNKNOWN',
          }));
          const steps = buildRelationshipExtractionWorkflowSteps(
            extractTextFromHtml(relContent),
            workflowEntities,
          );
          await this.executionService.create(
            'relationship-extraction',
            ExecutionPriority.NORMAL,
            {
              resourceId,
              projectId,
              entities: workflowEntities,
            },
            { steps },
          );
        }
      } catch (error) {
        errors.push(
          `Failed to create relationship extraction execution: ${error.message}`,
        );
      }
    }

    return errors;
  }

  async confirmEntity(
    id: number,
  ): Promise<{ success: boolean; message?: string }> {
    try {
      // Find the pending entity
      const pending = await this.repository.findOne({
        where: { id },
        relations: { entityType: true, resource: true },
      });

      if (!pending) {
        return { success: false, message: 'Pending entity not found' };
      }

      // Check if entity is already merged
      if (pending.status === 'merged') {
        return { success: false, message: 'Cannot confirm a merged entity' };
      }

      const entityTypeName = pending.entityType?.name;
      if (!entityTypeName) {
        return { success: false, message: 'Entity type is required' };
      }

      // Get resource to access project information
      const resource = await this.resourceService.findOne(pending.resourceId);
      if (!resource) {
        return { success: false, message: 'Resource not found' };
      }

      await this.materializePendingEntity(pending, resource);

      // The single-entity path must run the same post-confirmation work as the
      // bulk path once the resource has no pending entities left.
      const remaining = await this.repository.count({
        where: { resourceId: pending.resourceId, status: Not('merged') },
      });
      if (remaining === 0) {
        const errors = await this.finalizeResourceConfirmation(
          pending.resourceId,
          resource,
        );
        if (errors.length > 0) {
          return {
            success: true,
            message: `Entity confirmed, but: ${errors.join('; ')}`,
          };
        }
      }

      return { success: true, message: 'Entity confirmed successfully' };
    } catch (error) {
      console.error('Failed to confirm entity:', error);
      return {
        success: false,
        message: `Failed to confirm entity: ${error.message}`,
      };
    }
  }

  async mergeEntity(
    sourceId: number,
    targetType: 'pending' | 'confirmed',
    targetId: number,
    aliasScope: EntityScope,
  ): Promise<{ success: boolean; message: string }> {
    try {
      // Get source pending entity
      const sourcePending = await this.repository.findOne({
        where: { id: sourceId },
        relations: { entityType: true },
      });

      if (!sourcePending) {
        return { success: false, message: 'Source entity not found' };
      }

      // Create alias object from source entity
      const newAlias: EntityAlias = {
        locale: 'en', // Default locale
        value: sourcePending.name,
        scope: aliasScope,
      };

      if (targetType === 'pending') {
        // Merge into pending entity (update target aliases)
        const targetPending = await this.repository.findOneBy({ id: targetId });
        if (!targetPending) {
          return { success: false, message: 'Target pending entity not found' };
        }

        const currentAliases = targetPending.aliases || [];
        targetPending.aliases = [...currentAliases, newAlias];
        await this.repository.save(targetPending);

        // Mark source as merged (do not remove)
        sourcePending.status = 'merged';
        sourcePending.mergedTargetType = 'pending';
        sourcePending.mergedTargetId = targetId;
        sourcePending.mergedAt = new Date();
        const saved = await this.repository.save(sourcePending);

        return {
          success: true,
          message: 'Entity marked as merged into pending entity',
          pending: saved,
        } as any;
      } else {
        // Merge into confirmed entity (update confirmed aliases)
        const confirmedEntity = await this.entityService.findOne(targetId);
        if (!confirmedEntity) {
          return {
            success: false,
            message: 'Target confirmed entity not found',
          };
        }

        const currentAliases = confirmedEntity.aliases || [];
        const updatedAliases = [...currentAliases, newAlias];

        await this.entityService.update(targetId, {
          aliases: updatedAliases,
        });

        // Mark source as merged
        sourcePending.status = 'merged';
        sourcePending.mergedTargetType = 'confirmed';
        sourcePending.mergedTargetId = targetId;
        sourcePending.mergedAt = new Date();
        const saved = await this.repository.save(sourcePending);

        return {
          success: true,
          message: 'Entity marked as merged into confirmed entity',
          pending: saved,
        } as any;
      }
    } catch (error) {
      console.error('Merge entity error:', error);
      return { success: false, message: `Failed to merge: ${error.message}` };
    }
  }

  async clearByResourceId(resourceId: number): Promise<void> {
    await this.repository.delete({ resourceId });
  }

  async cancelMerge(
    sourceId: number,
  ): Promise<{ success: boolean; message: string }> {
    try {
      const source = await this.repository.findOneBy({ id: sourceId });
      if (!source)
        return { success: false, message: 'Source pending entity not found' };
      if (
        source.status !== 'merged' ||
        !source.mergedTargetType ||
        !source.mergedTargetId
      ) {
        return { success: false, message: 'Entity is not merged' };
      }

      // Build alias to remove
      const aliasToRemove: EntityAlias = {
        locale: 'en',
        value: source.name,
        scope: source.scope,
      };

      if (source.mergedTargetType === 'pending') {
        await this.removeAliasFromPendingTarget(
          source.mergedTargetId,
          aliasToRemove,
        );
      } else if (source.mergedTargetType === 'confirmed') {
        await this.removeAliasFromConfirmedTarget(
          source.mergedTargetId!,
          aliasToRemove,
        );
      }

      // Reset source merge fields
      source.status = 'pending';
      source.mergedTargetType = null;
      source.mergedTargetId = null;
      source.mergedAt = null;
      await this.repository.save(source);

      return { success: true, message: 'Merge cancelled successfully' };
    } catch (error) {
      console.error('Cancel merge error:', error);
      return {
        success: false,
        message: `Failed to cancel merge: ${error.message}`,
      };
    }
  }

  private async removeAliasFromPendingTarget(
    targetId: number,
    aliasToRemove: EntityAlias,
  ): Promise<void> {
    const target = await this.repository.findOneBy({ id: targetId });
    if (!target?.aliases) return;
    target.aliases = (target.aliases || []).filter(
      (a) =>
        !(a.value === aliasToRemove.value && a.scope === aliasToRemove.scope),
    );
    await this.repository.save(target);
  }

  private async removeAliasFromConfirmedTarget(
    targetId: number,
    aliasToRemove: EntityAlias,
  ): Promise<void> {
    const confirmed = await this.entityService.findOne(targetId);
    if (!confirmed?.aliases) return;
    // Confirmed entity alias shape may not include scope; remove by value match
    const filtered = (confirmed.aliases || []).filter(
      (a) => a.value !== aliasToRemove.value,
    );
    await this.entityService.update(confirmed.id, { aliases: filtered });
  }

  /**
   * Retranslate entity when name changes
   * Updates the current language and triggers missing translations.
   */
  async retranslateEntity(
    id: number,
    newName: string,
    currentLanguage: string,
    resourceLanguage: string,
    targetLanguage: string,
  ): Promise<{ success: boolean; message?: string }> {
    try {
      const pending = await this.repository.findOne({
        where: { id },
        relations: { entityType: true },
      });

      if (!pending) {
        return { success: false, message: 'Pending entity not found' };
      }

      // Update translations object
      const updatedTranslations = { ...pending.translations };

      // Update the current language translation with the new name
      if (currentLanguage !== 'en') {
        updatedTranslations[currentLanguage] = newName;
      }

      // Save updated translations
      pending.translations = updatedTranslations;
      await this.repository.save(pending);

      // Determine which languages need translation
      const languagesToTranslate: string[] = [];

      if (resourceLanguage !== 'en' && !updatedTranslations[resourceLanguage]) {
        languagesToTranslate.push(resourceLanguage);
      }

      if (
        targetLanguage !== 'en' &&
        targetLanguage !== resourceLanguage &&
        !updatedTranslations[targetLanguage]
      ) {
        languagesToTranslate.push(targetLanguage);
      }

      // If there are languages to translate, create a translation execution
      if (languagesToTranslate.length > 0) {
        const translationPayload = {
          resourceId: pending.resourceId,
          targetLanguages: languagesToTranslate,
          translationType: 'entity-retranslate' as const,
          entityId: pending.id,
        };

        const steps = buildTranslateWorkflowSteps({
          texts: [{ text: pending.name }],
          sourceLanguage: 'en',
          targetLanguages: languagesToTranslate,
          responseMode: 'targets',
        });
        await this.executionService.create(
          'translate',
          ExecutionPriority.NORMAL,
          translationPayload,
          { steps },
        );
      }

      return { success: true };
    } catch (error) {
      console.error('Failed to retranslate entity:', error);
      return {
        success: false,
        message: `Failed to retranslate: ${error.message}`,
      };
    }
  }
}
