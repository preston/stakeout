// Author: Preston Lee

import type { JobTypeDefinition } from './types.ts';

const types = new Map<string, JobTypeDefinition>();

export function registerJobType(definition: JobTypeDefinition): void {
  types.set(definition.jobType, definition);
}

export function getJobType(jobType: string): JobTypeDefinition | undefined {
  return types.get(jobType);
}

export function listJobTypes(): JobTypeDefinition[] {
  return [...types.values()].filter(type => !type.internal).sort((a, b) => a.name.localeCompare(b.name));
}
