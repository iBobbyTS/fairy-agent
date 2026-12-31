export type Output = { name: string; title?: string; base_revision_id?: string; allow_empty?: boolean; min_pages?: number; max_pages?: number };
type Text = { type: 'string' };
type RequiredText = Text & { required: true };
type Integer = { type: 'integer' };
type Flag = { type: 'boolean' };
type Item<T> = { type: 'object'; additionalProperties: false; properties: T };
export const outputItems: Item<{ name: RequiredText; title: Text; base_revision_id: Text; allow_empty: Flag; min_pages: Integer; max_pages: Integer }>;
export const artifactItems: Item<{ resource_id: RequiredText; revision_id: RequiredText; title: RequiredText;
  version: Integer & { required: true }; bytes: Integer & { required: true } }>;
export const executionFiles: {
  inputs: { type: 'array'; items: Item<{ revision_id: RequiredText; alias: RequiredText }> };
  outputs: { type: 'array'; items: typeof outputItems };
};
export const pythonParameters: typeof executionFiles & { code: RequiredText };
export const containerParameters: typeof executionFiles & { command: RequiredText; timeout_seconds: Integer; recreate: Flag };
export const outputGuidance: string;
export function validateOutputs(items: Output[], reject: (message: string) => Error): Output[];
export function renderDelivery(args: unknown, result: { text: string; artifacts: unknown[] }): { type: 'text'; text: string }[];
export function nativeBatch<T extends { name: string }>(declarations: Output[], deliveries: T[]): (T & { declaration: Output })[];
type Published = { id: string; revisionId?: string; resourceId: string; name: string; version: number; bytes: number };
export function reference(file: Published): { resource_id: string; revision_id: string; title: string; version: number; bytes: number };
export function nativeReceipt(output: string, checks: string[], saved: Published[]): {
  text: string; fileIds: string[]; artifacts: ReturnType<typeof reference>[];
};
