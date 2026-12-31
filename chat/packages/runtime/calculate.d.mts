import type { ToolDefinition } from './tools.mjs';
export function calculate(expression: string, options?: { precision?: number; unit?: string }): string;
export const calculateTool: ToolDefinition<{ expression: string; precision?: number; unit?: string }, { text: string }>;
