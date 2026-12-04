// Author: Preston Lee

import type { ValidationErrors } from '@stakeout/core';

export class ApiError extends Error {
  readonly status: number;
  readonly body: { message: string } | ValidationErrors;

  constructor(status: number, body: { message: string } | ValidationErrors) {
    super('message' in body && typeof body.message === 'string' ? body.message : 'Validation failed');
    this.status = status;
    this.body = body;
  }
}

export function notFound(): never {
  throw new ApiError(404, { message: 'Record not found.' });
}

export function requireUuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) notFound();
  return value;
}

export function requestRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, { message: 'A JSON object is required.' });
  return value as Record<string, unknown>;
}

export function nullableString(value: unknown): string | null | undefined {
  if (value === undefined || value === null || typeof value === 'string') return value;
  throw new ApiError(422, { message: 'Use text or null.' });
}

export function validatePresence(values: Record<string, unknown>): void {
  const errors: ValidationErrors = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined || typeof value === 'string' && value.trim().length === 0) {
      errors[key] = ["can't be blank"];
    }
  }
  if (Object.keys(errors).length > 0) throw new ApiError(422, errors);
}
