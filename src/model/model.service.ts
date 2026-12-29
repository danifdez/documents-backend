import { Injectable } from '@nestjs/common';
import { ExecutionPriority } from '../execution/execution-priority.enum';
import { ExecutionService } from '../execution/execution.service';
import { ResourceService } from '../resource/resource.service';
import { extractTextFromHtml } from '../utils/text';
import { buildSummarizeWorkflowSteps } from './summarize-workflow';
import { buildEntityExtractionWorkflowSteps } from './entity-extraction-workflow';
import { buildKeywordsWorkflowSteps } from './keywords-workflow';
import { buildKeyPointWorkflowSteps } from './key-point-workflow';
import { buildDateExtractionWorkflowSteps } from './date-extraction-workflow';
import { executionTaskWork } from '../execution/execution-task-payload.types';
import { ExecutionStepKind } from '../execution/execution-step-kind.enum';
import { EXECUTION_STEP_PRIORITY } from '../execution/execution-scheduling-policy';
import { RETRIEVAL_INPUT } from '../vector/ask-retrieval';
import { AgeGraphService } from '../graph/age-graph.service';
import { readFeaturesFromEnv } from '../common/feature-flags';
import { contentHash } from '../execution/execution-canonical';
import { buildTranslateWorkflowSteps } from './translate-workflow';
import { ExecutionAccessScope } from '../execution/execution.types';
import { BrowserInferenceDto } from './dto/browser-inference.dto';
import type { SummarizeDto } from './dto/model.dto';

@Injectable()
export class ModelService {
  constructor(
    private readonly executionService: ExecutionService,
    private readonly resourceService: ResourceService,
    private readonly graphService: AgeGraphService,
  ) {}

  async browserInference(
    request: BrowserInferenceDto,
    scope: ExecutionAccessScope,
    captureInference = false,
  ): Promise<{ executionId: string }> {
    const execution = await this.executionService.createInference(
      'browser-inference',
      ExecutionPriority.HIGH,
      {
        requestJson: request.requestJson,
        label: request.label,
        detail: request.detail,
      },
      {
        ownerPrincipal: scope.ownerPrincipal,
        finalizeOnFailure: true,
        requestId: request.requestId,
        ...(captureInference ? { captureInference: true } : {}),
      },
    );
    return { executionId: execution.executionId };
  }

  async ask(
    scope: ExecutionAccessScope,
    question: string,
    projectId?: number,
    requestId?: string,
    context?: string,
    limit?: number,
    scoreThreshold?: number,
  ): Promise<{ executionId: string }> {
    const graph = readFeaturesFromEnv().relationships
      ? await this.graphService.queryNeighborhoodForText(question, projectId)
      : { relationships: [] };
    const payload = {
      question,
      projectId,
      requestId,
      context,
      graphContext: graph.relationships,
      ...(limit != null ? { limit } : {}),
      ...(scoreThreshold != null ? { score_threshold: scoreThreshold } : {}),
    };
    const priority = EXECUTION_STEP_PRIORITY[ExecutionPriority.HIGH];
    const execution = await this.executionService.create(
      'ask',
      ExecutionPriority.HIGH,
      payload,
      {
        ownerPrincipal: scope.ownerPrincipal,
        requestId,
        steps: [
          {
            stepKind: ExecutionStepKind.SERVICE,
            requiredCapabilities: ['search'],
            priority,
            work: executionTaskWork(
              'search',
              {
                query: question,
                retrievalProfile: 'ask',
              },
              'Embed question',
            ),
          },
          {
            stepKind: ExecutionStepKind.INFERENCE,
            requiredCapabilities: ['ask'],
            priority,
            dependsOnPrevious: true,
            work: {
              ...executionTaskWork('ask', payload),
              coordination: { kind: RETRIEVAL_INPUT },
            },
          },
        ],
      },
    );
    return { executionId: execution.executionId };
  }

  async summarize(
    scope: ExecutionAccessScope,
    request: SummarizeDto,
    captureInference = false,
  ): Promise<{ executionId: string }> {
    const { targetLanguage, resourceId, targetDocId, text, type } = request;
    let sourceLanguage = request.sourceLanguage;
    let content: string | null = null;
    let plainText = false;
    if (resourceId) {
      const resource = await this.resourceService.findOne(resourceId);
      if (!resource) {
        throw new Error(`Resource with ID ${resourceId} not found`);
      }

      content = await this.resourceService.getContentById(resourceId);
      if (!content) {
        throw new Error(`Resource with ID ${resourceId} has no content`);
      }
      sourceLanguage = resource.language || 'en';
      if (
        resource.path &&
        resource.mimeType?.split(';', 1)[0].trim() === 'text/plain'
      ) {
        const { buffer } = await this.resourceService.getFileBuffer(resourceId);
        content = buffer.toString('utf8');
        plainText = true;
      }
    } else if (type === 'workspace-selection' && text) {
      content = text;
    }
    if (!content) throw new Error('Summarization content is required');

    const steps = buildSummarizeWorkflowSteps(
      content,
      targetLanguage,
      sourceLanguage,
      {
        selection: !resourceId && type === 'workspace-selection',
        plainText,
      },
    );

    const execution = await this.executionService.create(
      'summarize',
      ExecutionPriority.NORMAL,
      {
        sourceLanguage: sourceLanguage,
        targetLanguage: targetLanguage,
        resourceId: resourceId,
        targetDocId: targetDocId,
        type: type || 'resource',
      },
      {
        steps,
        ownerPrincipal: scope.ownerPrincipal,
        ...(captureInference ? { captureInference: true } : {}),
      },
    );
    return { executionId: execution.executionId };
  }

  async translate(
    scope: ExecutionAccessScope,
    resourceId: number,
    language: string,
  ): Promise<{ executionId: string }> {
    // Fetch the resource to get content and source language
    const resource = await this.resourceService.findOne(resourceId);
    if (!resource) {
      throw new Error(`Resource with ID ${resourceId} not found`);
    }

    const content = await this.resourceService.getContentById(resourceId);
    if (!content) {
      throw new Error(`Resource with ID ${resourceId} has no content`);
    }

    const sourceLanguage = resource.language || 'en';
    const extractedTexts = extractTextFromHtml(content);

    const steps = buildTranslateWorkflowSteps({
      texts: extractedTexts,
      sourceLanguage,
      targetLanguages: [language],
      responseMode: 'items',
    });
    const execution = await this.executionService.create(
      'translate',
      ExecutionPriority.NORMAL,
      {
        resourceId,
        sourceLanguage,
        targetLanguage: language,
        sourceContentHash: contentHash(content),
      },
      { steps, ownerPrincipal: scope.ownerPrincipal },
    );
    return { executionId: execution.executionId };
  }

  async extractEntities(
    scope: ExecutionAccessScope,
    resourceId: number,
  ): Promise<{ executionId: string }> {
    const resource = await this.resourceService.findOne(resourceId);
    if (!resource) {
      throw new Error(`Resource with ID ${resourceId} not found`);
    }

    const content = await this.resourceService.getContentById(resourceId);
    if (!content) {
      throw new Error(`Resource with ID ${resourceId} has no content`);
    }

    const extractedTexts = extractTextFromHtml(content);
    const steps = buildEntityExtractionWorkflowSteps(extractedTexts);

    const execution = await this.executionService.create(
      'entity-extraction',
      ExecutionPriority.NORMAL,
      {
        resourceId,
        sourceContentHash: contentHash(content),
        sourceLanguage: resource.language || 'en',
      },
      { steps, ownerPrincipal: scope.ownerPrincipal },
    );
    return { executionId: execution.executionId };
  }

  async extractDates(
    scope: ExecutionAccessScope,
    resourceId: number,
    sourceLanguage?: string,
  ): Promise<{ executionId: string }> {
    const resource = await this.resourceService.findOne(resourceId);
    if (!resource) {
      throw new Error(`Resource with ID ${resourceId} not found`);
    }

    const content = await this.resourceService.getContentById(resourceId);
    if (!content) {
      throw new Error(`Resource with ID ${resourceId} has no content`);
    }

    const language = sourceLanguage || resource.language || null;
    const anchorDate = resource.publicationDate
      ? String(resource.publicationDate).slice(0, 10)
      : null;
    const steps = buildDateExtractionWorkflowSteps(
      extractTextFromHtml(content),
      language,
      anchorDate,
    );
    const execution = await this.executionService.create(
      'date-extraction',
      ExecutionPriority.NORMAL,
      {
        resourceId,
        sourceContentHash: contentHash(content),
        detectedLanguage: language,
        anchorDate,
      },
      { steps, ownerPrincipal: scope.ownerPrincipal },
    );
    return { executionId: execution.executionId };
  }

  async keyPoints(
    scope: ExecutionAccessScope,
    resourceId: number,
    targetLanguage?: string,
  ): Promise<{ executionId: string }> {
    const resource = await this.resourceService.findOne(resourceId);
    if (!resource) {
      throw new Error(`Resource with ID ${resourceId} not found`);
    }

    // Prefer translated content if available
    let content =
      await this.resourceService.getTranslatedContentById(resourceId);
    if (!content) {
      content = await this.resourceService.getContentById(resourceId);
    }

    if (!content) {
      throw new Error(`Resource with ID ${resourceId} has no content`);
    }

    const effectiveTargetLanguage = targetLanguage || resource.language || 'en';
    const steps = buildKeyPointWorkflowSteps(
      extractTextFromHtml(content),
      effectiveTargetLanguage,
    );
    const execution = await this.executionService.create(
      'key-point',
      ExecutionPriority.NORMAL,
      {
        resourceId,
        targetLanguage: effectiveTargetLanguage,
      },
      { steps, ownerPrincipal: scope.ownerPrincipal },
    );
    return { executionId: execution.executionId };
  }

  async keywords(
    scope: ExecutionAccessScope,
    resourceId: number,
    targetLanguage?: string,
  ): Promise<{ executionId: string }> {
    const resource = await this.resourceService.findOne(resourceId);
    if (!resource) {
      throw new Error(`Resource with ID ${resourceId} not found`);
    }

    // Prefer translated content if available
    let content =
      await this.resourceService.getTranslatedContentById(resourceId);
    if (!content) {
      content = await this.resourceService.getContentById(resourceId);
    }

    if (!content) {
      throw new Error(`Resource with ID ${resourceId} has no content`);
    }

    const effectiveTargetLanguage = targetLanguage || resource.language || 'en';
    const steps = buildKeywordsWorkflowSteps(
      extractTextFromHtml(content),
      effectiveTargetLanguage,
    );
    const execution = await this.executionService.create(
      'keywords',
      ExecutionPriority.NORMAL,
      {
        resourceId,
        targetLanguage: effectiveTargetLanguage,
      },
      { steps, ownerPrincipal: scope.ownerPrincipal },
    );
    return { executionId: execution.executionId };
  }

  async semanticSearch(
    scope: ExecutionAccessScope,
    query: string | string[],
    projectId?: number,
    requestId?: string,
    limit?: number,
    scoreThreshold?: number,
  ): Promise<{ executionId: string }> {
    const execution = await this.executionService.create(
      'search',
      ExecutionPriority.HIGH,
      {
        query,
        projectId,
        requestId,
        limit: limit ?? 10,
        ...(scoreThreshold != null ? { score_threshold: scoreThreshold } : {}),
      },
      {
        ownerPrincipal: scope.ownerPrincipal,
        requestId,
      },
    );
    return { executionId: execution.executionId };
  }
}
