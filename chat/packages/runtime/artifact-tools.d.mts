import type { ContentBlock } from './llm.mjs';
type Text = { type: 'string' };
type RequiredText = Text & { required: true };
type Integer = { type: 'integer' };
type Flag = { type: 'boolean' };
type Output<T> = { schema: { type: 'object'; properties: T; additionalProperties: false };
  render: (args: unknown, result: unknown) => ContentBlock[] };
export const artifactRead: {
  name: 'artifact_read'; description: string;
  parameters: { id: RequiredText; revision_id: Text; list_revisions: Flag; version_id: Text; offset: Integer; page: Integer;
    sheet: Text; range: Text; image: Integer; bbox: { type: 'array'; items: { type: 'number' } }; ocr: Flag;
    at_seconds: { type: 'number' }; transcribe: Flag };
  output: Output<{ text: RequiredText; image: Text }>;
};
export function readReceipt(value: object): { text: string; image?: string };
export function artifactEdit<T extends 'chat' | 'ambient'>(from: T): {
  name: 'artifact_edit'; description: string;
  parameters: { id: RequiredText; old_string: Text; new_string: Text; replace_all: Flag; text: Text; title: Text;
    base_revision_id: RequiredText } & (T extends 'chat' ? { create_revision: Flag } : {});
  output: Output<{ id: RequiredText; kind: RequiredText; title: RequiredText; revisionId: RequiredText; versionId: Text;
    changed: Flag; uncommitted: Flag & { required: true }; replaced: Integer & { required: true }; replayed: Flag }>;
};
export type EditReceipt = { id: string; kind: 'document'; title: string; revisionId: string; versionId?: string;
  uncommitted: boolean; replaced: number; changed?: boolean; replayed?: boolean };
export function editReceipt(value: EditReceipt): EditReceipt;
