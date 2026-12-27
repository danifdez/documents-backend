import { ExecutionEntity } from '../execution/execution.entity';
import { ExecutionPublication } from '../execution-outbox/execution-publication';

export interface ExecutionProcessorResult {
  success: boolean;
  message?: string;
  reason?: string;
  publication?: ExecutionPublication;
  /** Persist a domain result in place of intermediate worker output at completion. */
  finalResult?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ExecutionProcessor {
  process(execution: ExecutionEntity): Promise<ExecutionProcessorResult>;
  canProcess(taskType: string): boolean;
}
