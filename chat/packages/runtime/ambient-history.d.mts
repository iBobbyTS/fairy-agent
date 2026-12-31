interface AmbientHistoryTool {
  name: string;
  description: string;
  parameters: Record<string, { type: string; [key: string]: unknown }>;
}
export const ambientSearch: AmbientHistoryTool;
export const ambientExcerpt: AmbientHistoryTool;
