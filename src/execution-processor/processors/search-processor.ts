import { Injectable } from '@nestjs/common';
import {
  ExecutionProcessor,
  ExecutionProcessorResult,
} from '../execution-processor.interface';
import { ExecutionEntity } from '../../execution/execution.entity';

import {
  VectorStoreService,
  type WorkspaceHit,
} from '../../vector/vector-store.service';
import type { SearchExecutionPayload } from '../../execution/execution-task-payload.types';
import { traceRetrieval } from '../../telemetry/telemetry';

@Injectable()
export class SearchProcessor implements ExecutionProcessor {
  private readonly TASK_TYPE = 'search';

  constructor(private readonly vectors: VectorStoreService) {}

  canProcess(taskType: string): boolean {
    return taskType === this.TASK_TYPE;
  }

  async process(execution: ExecutionEntity): Promise<ExecutionProcessorResult> {
    const {
      query,
      projectId,
      limit = 10,
      score_threshold,
      requestId,
    } = execution.payload as SearchExecutionPayload;
    const result = execution.result as {
      results?: WorkspaceHit[];
      queryEmbedding?: unknown;
      queryEmbeddings?: unknown[];
    } | null;
    const retrieve = (text: string, embedding: unknown) =>
      traceRetrieval(execution.traceContext, text, () =>
        this.vectors.searchWorkspace(
          embedding,
          projectId,
          limit,
          score_threshold,
        ),
      );

    let results: WorkspaceHit[] | WorkspaceHit[][];
    if (Array.isArray(query)) {
      const embeddings = result?.queryEmbeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== query.length) {
        throw new Error('Expected one embedding per query');
      }
      // Preserve empty groups and query order without exhausting the DB pool.
      const groups: WorkspaceHit[][] = [];
      for (const [index, text] of query.entries()) {
        groups.push(await retrieve(text, embeddings[index]));
      }
      results = groups;
    } else {
      // In-flight requests from older workers already contain ranked hits.
      results = Array.isArray(result?.results)
        ? result.results
        : await retrieve(query, result?.queryEmbedding);
    }

    return {
      success: true,
      finalResult: { results },
      publication: {
        socketEvent: 'searchResponse',
        payload: { results, requestId },
      },
    };
  }
}
