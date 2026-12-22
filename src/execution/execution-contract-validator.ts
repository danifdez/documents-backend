import { BadRequestException, Injectable } from '@nestjs/common';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

@Injectable()
export class ExecutionContractValidator {
  private readonly eventValidator: ValidateFunction;
  private readonly artifactValidator: ValidateFunction;
  private readonly bundleValidator: ValidateFunction;
  private readonly assignmentValidator: ValidateFunction;
  private readonly resultValidator: ValidateFunction;
  private readonly toolInvocationValidator: ValidateFunction;
  private readonly toolPlanValidator: ValidateFunction;
  private readonly toolResultValidator: ValidateFunction;
  private readonly workerRegistrationValidator: ValidateFunction;
  private readonly confirmationValidator: ValidateFunction;

  constructor() {
    const ajv = this.createAjv();
    const validators = this.getValidators(ajv);
    this.eventValidator = validators.event;
    this.artifactValidator = validators.artifact;
    this.bundleValidator = validators.bundle;
    this.assignmentValidator = validators.assignment;
    this.resultValidator = validators.result;
    this.toolInvocationValidator = validators.toolInvocation;
    this.toolPlanValidator = validators.toolPlan;
    this.toolResultValidator = validators.toolResult;
    this.workerRegistrationValidator = validators.workerRegistration;
    this.confirmationValidator = validators.confirmation;
  }

  private createAjv(): Ajv2020 {
    const root = this.resolveSchemaRoot();
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    for (const path of this.schemaPaths(root)) {
      ajv.addSchema(JSON.parse(readFileSync(path, 'utf8')));
    }
    return ajv;
  }

  private getValidators(ajv: Ajv2020) {
    const validators = {
      event: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/execution-event.schema.json',
      ),
      artifact: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/artifact-manifest.schema.json',
      ),
      bundle: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/execution-bundle.schema.json',
      ),
      assignment: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/step-assignment.schema.json',
      ),
      result: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/step-result.schema.json',
      ),
      toolInvocation: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/tool-invocation.schema.json',
      ),
      toolPlan: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/tool-plan.schema.json',
      ),
      toolResult: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/tool-result.schema.json',
      ),
      workerRegistration: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/worker-registration.schema.json',
      ),
      confirmation: ajv.getSchema(
        'https://documents.local/harness/v1/schemas/confirmation.schema.json',
      ),
    };
    if (Object.values(validators).some((validator) => !validator)) {
      throw new Error('Canonical execution v1 schemas are incomplete');
    }
    return validators as Record<keyof typeof validators, ValidateFunction>;
  }

  assertEvent(value: Record<string, unknown>): void {
    this.assert(this.eventValidator, value, 'event');
  }

  assertArtifact(value: Record<string, unknown>): void {
    this.assert(this.artifactValidator, value, 'artifact');
  }

  assertBundle(value: Record<string, unknown>): void {
    this.assert(this.bundleValidator, value, 'bundle');
  }

  assertStepAssignment(value: Record<string, unknown>): void {
    this.assert(this.assignmentValidator, value, 'step assignment');
  }

  assertStepResult(value: Record<string, unknown>): void {
    this.assert(this.resultValidator, value, 'step result');
  }

  assertToolInvocation(value: Record<string, unknown>): void {
    this.assert(this.toolInvocationValidator, value, 'tool invocation');
  }

  assertToolPlan(value: Record<string, unknown>): void {
    this.assert(this.toolPlanValidator, value, 'tool plan');
  }

  assertToolResult(value: Record<string, unknown>): void {
    this.assert(this.toolResultValidator, value, 'tool result');
  }

  assertWorkerRegistration(value: Record<string, unknown>): void {
    this.assert(this.workerRegistrationValidator, value, 'worker registration');
  }

  assertConfirmation(value: Record<string, unknown>): void {
    this.assert(this.confirmationValidator, value, 'confirmation');
  }

  private assert(
    validator: ValidateFunction,
    value: unknown,
    label: string,
  ): void {
    if (!validator(value)) {
      const details = validator.errors
        ?.map((error) => `${error.instancePath || '/'} ${error.message}`)
        .join('; ');
      throw new BadRequestException(
        `Invalid canonical execution ${label}: ${details}`,
      );
    }
  }

  private resolveSchemaRoot(): string {
    const candidates = [
      resolve(process.cwd(), 'contracts/execution/v1/schemas'),
      resolve(__dirname, '../../../contracts/execution/v1/schemas'),
    ];
    const root = candidates.find((candidate) => existsSync(candidate));
    if (!root)
      throw new Error('Canonical execution v1 schemas are unavailable');
    return root;
  }

  private schemaPaths(root: string): string[] {
    return readdirSync(root, { withFileTypes: true })
      .flatMap((entry) => {
        const child = join(root, entry.name);
        if (entry.isDirectory()) return this.schemaPaths(child);
        return entry.name.endsWith('.json') ? [child] : [];
      })
      .sort();
  }
}
