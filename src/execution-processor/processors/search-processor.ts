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
    } | null;
    // In-flight requests from older workers already contain ranked hits.
    const results = Array.isArray(result?.results)
      ? result.results
      : await traceRetrieval(execution.traceContext, query, () =>
          this.vectors.searchWorkspace(
            result?.queryEmbedding,
            projectId,
            limit,
            score_threshold,
          ),
        );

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
