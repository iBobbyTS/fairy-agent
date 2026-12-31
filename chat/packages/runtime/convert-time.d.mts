import type { ToolDefinition } from './tools.mjs';
export function convertTime(instant: string, timeZone: string): string;
export const convertTimeTool: ToolDefinition<{ instant: string; time_zone: string }, { text: string }>;
