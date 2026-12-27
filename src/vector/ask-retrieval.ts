import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import type { ExecutionArtifactStorageService } from '../execution/execution-artifact-storage.service';
import { contentHash } from '../execution/execution-canonical';
import { ExecutionEventEntity } from '../execution/execution-event.entity';
import { ExecutionEntity } from '../execution/execution.entity';
import { ExecutionStepEntity } from '../execution/execution-step.entity';
import { executionStepOutputValue } from '../execution/execution-step-result';
import { ExecutionStepStatus } from '../execution/execution-step-status.enum';
import type { AskExecutionPayload } from '../execution/execution-task-payload.types';
import { traceRetrieval } from '../telemetry/telemetry';
import { MAX_CANDIDATES, retrievePassages } from './retrieval';

export const RETRIEVAL_INPUT = 'retrieved_passages';

/** Resolve scope from the execution, never from a worker-supplied project ID.
 * Keep the selected context stable across inference retries. */
export async function materializeAskRetrieval(
  manager: EntityManager,
  candidate: ExecutionStepEntity,
  predecessorId: string,
  storage: ExecutionArtifactStorageService,
): Promise<void> {
  const execution = await manager.getRepository(ExecutionEntity).findOneBy({
    executionId: candidate.executionId,
  });
  const previous = await manager.getRepository(ExecutionStepEntity).findOneBy({
    executionId: candidate.executionId,
    stepId: predecessorId,
  });
  if (
    execution?.taskType !== 'ask' ||
    candidate.work.taskType !== 'ask' ||
    previous?.status !== ExecutionStepStatus.COMPLETED ||
    previous.work.taskType !== 'search'
  ) {
    throw new ConflictException('invalid_retrieval_dependency');
  }
  const plan = executionStepOutputValue(previous.result) as {
    queryEmbedding: unknown;
    limit: number;
    score_threshold?: number | null;
  };
  const { question, projectId, limit, score_threshold } =
    execution.payload as AskExecutionPayload;
  let candidateCount = 0;
  const hits = await traceRetrieval(
    execution.traceContext,
    question,
    async () => {
      const result = await retrievePassages(manager, plan.queryEmbedding, {
        scope: { kind: 'workspace', projectId, candidateLimit: MAX_CANDIDATES },
        limit: limit ?? plan.limit,
        threshold: score_threshold ?? plan.score_threshold,
      });
      candidateCount = result.candidateCount;
      return result.hits;
    },
  );
  const finish = await manager.getRepository(ExecutionEventEntity).findOne({
    where: {
      rootExecutionId: execution.rootExecutionId,
      operationId: previous.operationId,
      eventType: 'operation.finished',
    },
    order: { sequence: 'DESC' },
  });
  if (!finish) throw new ConflictException('retrieval_finish_missing');
  const body = Buffer.from(JSON.stringify({ candidateCount, hits }), 'utf8');
  const artifactId = randomUUID();
  await storage.save(manager, {
    artifactId,
    rootExecutionId: execution.rootExecutionId,
    kind: RETRIEVAL_INPUT,
    contentHash: contentHash(body),
    size: String(body.length),
    mediaType: 'application/json',
    encoding: 'identity',
    dataClassification: 'workspace',
    redaction: { applied: false },
    retentionClass: 'operational',
    createdByEventId: finish.eventId,
    inputSourceIds: [],
    body,
  });
  candidate.inputArtifactRefs.push({ role: RETRIEVAL_INPUT, artifactId });
}
