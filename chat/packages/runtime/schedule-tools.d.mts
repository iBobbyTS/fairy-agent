type Fields = Record<string, unknown>;
type Action = 'list' | 'view' | 'create' | 'edit' | 'delete';
export const scheduleTools: { name: string; action: Action; description: string; parameters: Record<string, { type: string }> }[];
export const schedulePath: string;
export type ScheduleRemote = (path: string, request: Fields, signal?: AbortSignal) => Promise<unknown>;
export function scheduleManager(here: string, local: (action: Action, id: string, input: Fields, source?: string) => unknown,
  remote: ScheduleRemote, Failure: new(status: number, message: string) => Error, now?: () => number): {
  perform(request: Fields): unknown;
  manage(request: Fields, signal?: AbortSignal, source?: string): Promise<unknown>;
  http(method: string | undefined, suffix: string, body: () => Promise<Fields>): Promise<unknown>;
};
export function scheduleResult(value: unknown): unknown;
