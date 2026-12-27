import type { DataSource, EntityManager } from 'typeorm';

export interface Passage {
  sourceName?: string | null;
  text: string;
  metadata: Record<string, unknown>;
  score: number;
}

export type RetrievalScope =
  | { kind: 'workspace'; projectId?: number; candidateLimit?: number }
  | {
      kind: 'indexed-files';
      ownerType: 'agent' | 'assistant';
      ownerId: number;
    };

export interface RetrievalOptions {
  scope: RetrievalScope;
  limit: number;
  threshold?: number | null;
}

export const EMBEDDING_DIMENSIONS = 768;
export const MAX_CANDIDATES = 5_000;

function scopedCandidates(scope: RetrievalScope) {
  if (scope.kind === 'indexed-files') {
    if (
      !['agent', 'assistant'].includes(scope.ownerType) ||
      !Number.isSafeInteger(scope.ownerId) ||
      scope.ownerId <= 0
    ) {
      throw new Error('Invalid indexed file owner');
    }
    return {
      sql: `SELECT c.id, c.embedding,
                   c.payload || jsonb_build_object(
                     'indexed_file_id', f.id, 'filename', f.filename
                   ) AS payload,
                   NULL::text AS source_id, NULL::text AS source_type, NULL::text AS project_id
              FROM indexed_file_chunks c
              JOIN indexed_files f ON f.id = c.indexed_file_id
             WHERE c.owner_tag = $2
               AND f.owner_type || ':' || f.owner_id::text = $2`,
      params: [`${scope.ownerType}:${scope.ownerId}`],
    };
  }
  if (
    scope.kind !== 'workspace' ||
    (scope.projectId != null &&
      (!Number.isSafeInteger(scope.projectId) || scope.projectId <= 0))
  ) {
    throw new Error('Invalid workspace scope');
  }
  const cap = scope.candidateLimit;
  if (
    cap != null &&
    (!Number.isInteger(cap) || cap < 1 || cap > MAX_CANDIDATES)
  ) {
    throw new Error('Invalid candidate limit');
  }
  return {
    sql: `SELECT id, embedding, payload, source_id, source_type, project_id
            FROM rag_chunks
           WHERE source_type IN ('resource', 'doc', 'knowledge')
             AND project_id IS NOT DISTINCT FROM $2
           ${cap == null ? '' : 'ORDER BY id LIMIT $4'}`,
    params: [
      scope.projectId == null ? null : String(scope.projectId),
      ...(cap == null ? [] : [cap]),
    ],
  };
}

/** Rank before applying consumer-specific deduplication or grouping. */
export async function retrievePassages(
  db: DataSource | EntityManager,
  embedding: unknown,
  { scope, limit, threshold }: RetrievalOptions,
): Promise<{ hits: Passage[]; candidateCount: number }> {
  if (
    !Array.isArray(embedding) ||
    embedding.length !== EMBEDDING_DIMENSIONS ||
    !embedding.every(Number.isFinite) ||
    !embedding.some((value) => value !== 0)
  ) {
    throw new Error('Invalid query embedding');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid search limit');
  if (threshold != null && !Number.isFinite(threshold))
    throw new Error('Invalid score threshold');
  const { sql, params } = scopedCandidates(scope);
  const count = scope.kind === 'workspace' && scope.candidateLimit != null;
  const [owner, ...extra] = params;
  // Sorting by similarity gives an exact ranking even under project filters.
  const rows: Array<Passage & { candidateCount?: number }> = await db.query(
    `WITH candidates AS (${sql}), hits AS (
         SELECT id, source_type, source_id, project_id, payload,
                1 - (embedding <=> $1::vector) AS score
           FROM candidates
          WHERE vector_norm(embedding) > 0
          ORDER BY score DESC, id COLLATE "C"
          LIMIT $3
       )
       SELECT h.payload->>'text' AS text, h.payload AS metadata,
              ${count ? 'totals.n AS "candidateCount",' : ''}
              h.score, d.name AS "sourceName"
         FROM ${
           count
             ? '(SELECT count(*)::int AS n FROM candidates) totals LEFT JOIN hits h ON true'
             : 'hits h'
         }
         LEFT JOIN docs d
           ON h.source_type = 'doc'
          AND d.id = substring(h.source_id FROM '^doc_([0-9]{1,10})$')::bigint
          AND d."projectId"::text IS NOT DISTINCT FROM h.project_id
        ORDER BY h.score DESC, h.id COLLATE "C"`,
    [`[${embedding.join(',')}]`, owner, limit, ...extra],
  );
  return {
    candidateCount: rows[0]?.candidateCount ?? rows.length,
    hits: rows
      .filter(
        ({ score }) =>
          score != null && (threshold == null || score >= threshold),
      )
      .map(({ text, metadata, score, sourceName }) => ({
        text: text ?? '',
        metadata,
        score,
        sourceName,
      })),
  };
}
