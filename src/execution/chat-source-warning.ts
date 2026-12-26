import { EntityManager } from 'typeorm';
import { ExecutionStepEntity } from './execution-step.entity';
import { WORKSPACE_FILE_READ_TOOL_NAME } from './execution-tool.constants';

export interface ReadOutcome {
  filename: string;
  outcome: string;
}

export function sourceWarning(reads: ReadOutcome[]) {
  const missing = new Set<string>();
  for (const { filename, outcome } of reads) {
    if (!filename) continue;
    if (outcome === 'failed' || outcome === 'not_executed')
      missing.add(filename);
    if (outcome === 'succeeded') missing.delete(filename);
  }
  return missing.size
    ? { kind: 'source_unavailable', filenames: [...missing] }
    : null;
}

// Keep warnings out of the model's conversation history and the terminal error.
// Only project file names from this turn, never tool payloads or file contents.
export async function chatSourceWarning(
  manager: EntityManager,
  executionId: string,
) {
  const reads = await manager
    .getRepository(ExecutionStepEntity)
    .createQueryBuilder('step')
    .select(
      "step.work #>> '{toolPlan,normalizedArguments,filename}'",
      'filename',
    )
    .addSelect("step.result #>> '{toolResult,status}'", 'outcome')
    .where('step.executionId = :executionId', { executionId })
    .andWhere("step.work ->> 'taskType' = :tool", {
      tool: WORKSPACE_FILE_READ_TOOL_NAME,
    })
    .orderBy('step.createdAt', 'ASC')
    .addOrderBy('step.stepId', 'ASC')
    .getRawMany<ReadOutcome>();
  return sourceWarning(reads);
}
