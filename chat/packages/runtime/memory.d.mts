export interface MemoryAccess { proof: string; titles: string[]; create: boolean }
interface MemoryView { id: string; access?: MemoryAccess }
interface MemoryArgs { action: string; space?: string; title?: string; content?: string }
export interface VisibleChange { action: string; space: string; title: string; proof: string; content?: string }
export const memoryTool: {
  name: 'update_memory';
  description: string;
  parameters: {
    action: { type: 'string'; enum: ['guide', 'save', 'correct', 'forget']; required: true };
    space: { type: 'string'; description: string };
    title: { type: 'string'; description: string };
    content: { type: 'string'; description: string };
  };
};
export function hasCredential(text: string): boolean;
export function safeDreamText(text: string): string;
export function safeProse(text: string): string;
export function memoryControl(text: string): boolean;
export function preferenceRequest(text: string): 'read' | 'save' | 'clear' | undefined;
export function topicRequest(question: string, action?: string): boolean;
export function isTopicText(text: string): boolean;
export function memoryGuide(items: MemoryView[], question: string): string;
export function memoryChange(items: MemoryView[], question: string, args: MemoryArgs): VisibleChange | undefined;
