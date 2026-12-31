export type TaskSchedule = {
  unit: 'once' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';
  interval: number; startDate: string; time: string; timeZone: string;
  weekdays?: number[]; monthMode?: 'day' | 'last' | 'weekday';
  day?: number; weekday?: number; ordinal?: number; month?: number;
};
export function normalizeSchedule(input: unknown): TaskSchedule;
export function occurrences(input: unknown, after: number, count?: number): number[];
