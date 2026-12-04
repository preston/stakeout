// Author: Preston Lee

export const SCHEDULE_FREQUENCIES = ['every_minute', 'hourly', 'daily'] as const;
export type ScheduleFrequency = (typeof SCHEDULE_FREQUENCIES)[number];

export interface ScheduleTiming {
  frequency: ScheduleFrequency;
  minuteOfHour: number;
  hourOfDay: number;
}

export function isScheduleFrequency(value: string): value is ScheduleFrequency {
  return (SCHEDULE_FREQUENCIES as readonly string[]).includes(value);
}

export function parseScheduleTiming(body: Record<string, unknown>, fallback?: Partial<ScheduleTiming>): ScheduleTiming {
  const frequencyRaw = String(body['frequency'] ?? fallback?.frequency ?? '').trim();
  if (!isScheduleFrequency(frequencyRaw)) throw new Error('frequency must be every_minute, hourly, or daily');
  return {
    frequency: frequencyRaw,
    minuteOfHour: clampInt(body['minuteOfHour'] ?? fallback?.minuteOfHour ?? 0, 0, 59, 'minuteOfHour'),
    hourOfDay: clampInt(body['hourOfDay'] ?? fallback?.hourOfDay ?? 0, 0, 23, 'hourOfDay'),
  };
}

export function formatScheduleTiming(timing: ScheduleTiming): string {
  switch (timing.frequency) {
    case 'every_minute': return 'Every minute (UTC)';
    case 'hourly': return `Hourly at :${pad2(timing.minuteOfHour)} UTC`;
    case 'daily': return `Daily at ${pad2(timing.hourOfDay)}:${pad2(timing.minuteOfHour)} UTC`;
  }
}

export function scheduleBucketKey(scheduleId: string, frequency: ScheduleFrequency, runAt: Date): string {
  const ymd = `${runAt.getUTCFullYear()}-${pad2(runAt.getUTCMonth() + 1)}-${pad2(runAt.getUTCDate())}`;
  switch (frequency) {
    case 'every_minute': return `${scheduleId}:${ymd}T${pad2(runAt.getUTCHours())}:${pad2(runAt.getUTCMinutes())}`;
    case 'hourly': return `${scheduleId}:${ymd}T${pad2(runAt.getUTCHours())}`;
    case 'daily': return `${scheduleId}:${ymd}`;
  }
}

export function computeNextRunAt(timing: ScheduleTiming, fromDate = new Date()): Date {
  switch (timing.frequency) {
    case 'every_minute': return nextUtcMinuteBoundary(fromDate);
    case 'hourly': return nextUtcOccurrence(fromDate, { hour: null, minute: timing.minuteOfHour });
    case 'daily': return nextUtcOccurrence(fromDate, { hour: timing.hourOfDay, minute: timing.minuteOfHour });
  }
}

function nextUtcMinuteBoundary(fromDate: Date): Date {
  return new Date(Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate(), fromDate.getUTCHours(), fromDate.getUTCMinutes() + 1, 0, 0));
}

function nextUtcOccurrence(fromDate: Date, target: { hour: number | null; minute: number }): Date {
  const fromMs = fromDate.getTime();
  let year = fromDate.getUTCFullYear();
  let month = fromDate.getUTCMonth();
  let day = fromDate.getUTCDate();
  let hour = target.hour ?? fromDate.getUTCHours();
  const minute = target.minute;
  let candidate = Date.UTC(year, month, day, hour, minute, 0, 0);
  if (candidate <= fromMs) {
    if (target.hour === null) {
      hour += 1;
      if (hour >= 24) {
        hour = 0;
        const next = new Date(Date.UTC(year, month, day + 1));
        year = next.getUTCFullYear();
        month = next.getUTCMonth();
        day = next.getUTCDate();
      }
      candidate = Date.UTC(year, month, day, hour, minute, 0, 0);
    } else {
      const next = new Date(Date.UTC(year, month, day + 1));
      candidate = Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate(), hour, minute, 0, 0);
    }
  }
  return new Date(candidate);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function clampInt(value: unknown, min: number, max: number, field: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${field} must be an integer between ${min} and ${max}`);
  return n;
}
