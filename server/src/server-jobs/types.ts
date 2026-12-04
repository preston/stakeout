// Author: Preston Lee

import type { Prisma, PrismaClient } from '@prisma/client';
import type { Pool } from 'pg';
import type { SmtpSettings } from '../config.ts';

export type ServerJobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export type JobDb = PrismaClient | Prisma.TransactionClient;

export interface JobProgressUpdate {
  progressPct?: number;
  processedItems?: number;
  totalItems?: number;
  currentStep?: number;
  totalSteps?: number;
}

export class JobCancelledError extends Error {
  constructor(message = 'Job was cancelled') {
    super(message);
    this.name = 'JobCancelledError';
  }
}

export class JobDeferredError extends Error {
  readonly availableAt: Date;
  constructor(availableAt: Date) { super('Waiting for earlier delivery'); this.name = 'JobDeferredError'; this.availableAt = availableAt; }
}

export interface JobContext {
  prisma: PrismaClient;
  database?: Pool;
  smtp?: SmtpSettings | null;
  publicUrl?: string;
  signal: AbortSignal;
  jobId: string;
  payload: Record<string, unknown>;
  updateProgress: (update: JobProgressUpdate) => Promise<void>;
  isCancelled: () => Promise<boolean>;
}

export type JobHandler = (ctx: JobContext) => Promise<Record<string, unknown> | void>;

export interface JobTypeDefinition {
  internal?: boolean;
  jobType: string;
  name: string;
  description: string;
  defaultPayload?: Record<string, unknown>;
  handler: JobHandler;
}

export interface EnqueueJobOptions {
  idempotencyKey?: string;
  availableAt?: Date;
  scheduleId?: string | null;
  createdByUserId?: string | null;
  priority?: number;
  maxAttempts?: number;
  retryUntil?: Date;
}

export interface EnqueuedJob {
  id: string;
  status: string;
  jobType: string;
  created: boolean;
}
