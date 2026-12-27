import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { VectorStoreService } from '../../vector/vector-store.service';
import { traceRetrieval } from '../../telemetry/telemetry';
import type { IndexedFileSearchPayload } from '../../execution/execution-task-payload.types';
import {
  ExecutionProcessor,
  ExecutionProcessorResult,
} from '../execution-processor.interface';
import { ExecutionEntity } from '../../execution/execution.entity';
import { IndexedFileEntity } from '../../indexed-file/indexed-file.entity';

@Injectable()
export class VectorSearchProcessor implements ExecutionProcessor {
  private readonly taskTypes = new Set(['indexed-file-search']);

  constructor(
    @InjectRepository(IndexedFileEntity)
    private readonly indexedFileRepository: Repository<IndexedFileEntity>,
    private readonly vectors: VectorStoreService,
  ) {}

  canProcess(taskType: string): boolean {
    return this.taskTypes.has(taskType);
  }

  async process(execution: ExecutionEntity): Promise<ExecutionProcessorResult> {
    const result = execution.result as Record<string, unknown> | null;
    if (result?.queryEmbedding != null) {
      const {
        query,
        ownerType,
        ownerId,
        limit: requested,
        score_threshold,
      } = execution.payload as IndexedFileSearchPayload;
      const limit = Math.max(1, Math.min(requested || 10, 100));
      const hits = await traceRetrieval(execution.traceContext, query, () =>
        this.vectors.searchIndexedFiles(
          result.queryEmbedding,
          ownerType,
          ownerId,
          Math.min(limit * 3, 100),
          score_threshold,
        ),
      );
      const files = new Map<
        number,
        {
          indexedFileId: number;
          filename: string;
          snippet: string;
          score: number;
        }
      >();
      for (const { text, metadata, score } of hits) {
        const indexedFileId = this.positiveId(metadata.indexed_file_id);
        if (files.has(indexedFileId)) continue;
        const chars = Array.from(text.trim());
        files.set(indexedFileId, {
          indexedFileId,
          filename: String(metadata.filename ?? ''),
          score,
          snippet:
            chars.length > 300
              ? chars.slice(0, 300).join('') + '…'
              : chars.join(''),
        });
      }
      const results = [...files.values()]
        .sort((a, b) => b.score - a.score || a.indexedFileId - b.indexedFileId)
        .slice(0, limit);
      await this.validateIndexedFileResults(execution, results);
      return {
        success: true,
        resultCount: results.length,
        finalResult: { results },
      };
    }
    // Older, already dispatched jobs carry their scoped results.
    if (!Array.isArray(result?.results)) {
      throw new TypeError(`${execution.taskType} result requires results`);
    }
    await this.validateIndexedFileResults(execution, result.results);
    return { success: true, resultCount: result.results.length };
  }

  private async validateIndexedFileResults(
    execution: ExecutionEntity,
    results: unknown[],
  ): Promise<void> {
    const ownerId = this.positiveId(execution.payload['ownerId']);
    const ownerType = execution.payload['ownerType'];
    if (ownerType !== 'assistant' && ownerType !== 'agent') {
      throw new Error('indexed-file-search ownerType is invalid');
    }
    const normalizedOwnerType = ownerType;
    const ids = this.resultIds(results, 'indexedFileId');
    if (!ids.length) return;
    const rows = await this.indexedFileRepository.find({
      where: { id: In(ids), ownerId, ownerType: normalizedOwnerType },
      select: { id: true },
    });
    this.assertSameIds(
      ids,
      rows.map((row) => row.id),
      'indexed-file-search',
    );
  }

  private resultIds(results: unknown[], field: string): number[] {
    const ids = results.map((result) => {
      if (!result || typeof result !== 'object') {
        throw new Error(`Vector search result requires ${field}`);
      }
      const id = this.positiveId((result as Record<string, unknown>)[field]);
      const score = (result as Record<string, unknown>)['score'];
      if (typeof score !== 'number' || !Number.isFinite(score)) {
        throw new TypeError('Vector search result score is invalid');
      }
      return id;
    });
    return [...new Set(ids)];
  }

  private positiveId(value: unknown): number {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error('Vector search identity is invalid');
    }
    return id;
  }

  private assertSameIds(
    expected: number[],
    actual: number[],
    taskType: string,
  ): void {
    const actualIds = new Set(actual);
    if (expected.some((id) => !actualIds.has(id))) {
      throw new Error(`${taskType} result is outside its owner scope`);
    }
  }
}
