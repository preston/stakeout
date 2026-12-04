// Author: Preston Lee

import { registerBuiltinJobs } from './handlers.ts';

let ready = false;

export function initializeServerJobs(): void {
  if (ready) return;
  registerBuiltinJobs();
  ready = true;
}
