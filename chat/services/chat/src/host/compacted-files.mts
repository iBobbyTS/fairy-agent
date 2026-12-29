import type { SessionEvent } from '../../../../packages/runtime/session.mjs';
import { isJsonSchemaRecord } from '../../../../packages/runtime/tools.mjs';
import { ARTIFACT_SAVED } from './artifact-edits.mjs';
import { fileIdPattern } from './files.mjs';
import { NATIVE_DELIVERY, NATIVE_TOOL } from './native-execution.mjs';
import { PYTHON_TOOL } from './sandbox.mjs';

const edits = new Set(['artifact_edit', 'artifact_edit_document', 'artifact_create_document']);
const validId = (id: unknown): id is string => typeof id === 'string' && fileIdPattern.test(id);

// The execution tools append one JSON receipt after stdout. It can label a confirmed
// revision, never establish delivery on its own.
function receipt(text: string) {
  const line = text.slice(text.lastIndexOf('\n') + 1);
  try {
    const value: unknown = JSON.parse(line);
    if (isJsonSchemaRecord(value) && Array.isArray(value.artifacts)) return value.artifacts.filter(isJsonSchemaRecord);
  } catch { /* Older deliveries may have only the host's file IDs. */ }
  return [];
}

export function compactedFiles(events: readonly SessionEvent[]): { name: string; revisionId: string }[] {
  const calls = new Map<string, string>();
  const latest = new Map<string, { name: string; revisionId: string }>();
  function remember(id: unknown, title: unknown, revisionId: unknown) {
    if (!validId(id) || !validId(revisionId)) return;
    latest.delete(id);
    latest.set(id, { name: typeof title === 'string' ? title : '', revisionId });
  }

  for (const { type, data } of events) {
    if (type === ARTIFACT_SAVED) {
      const { id, title, revisionId } = data.artifact;
      remember(id, title, revisionId);
    }
    if (type === 'turn/start' || type === 'turn/end') calls.clear();
    if (type === 'tool/call') calls.set(data.callId, data.name);
    if (type !== 'tool/result') continue;
    const { message, meta } = data;
    const name = calls.get(message.source.callId);
    calls.delete(message.source.callId);
    if (!name || message.isError || !meta || (message.name && message.name !== name)) continue;
    if (edits.has(name) && meta.kind === 'chat-artifact') {
      const doc = meta.artifact;
      if (isJsonSchemaRecord(doc) && doc.kind === 'document') remember(doc.id, doc.title, doc.revisionId);
      continue;
    }
    if (name !== NATIVE_TOOL && name !== PYTHON_TOOL && name !== 'imagegen') continue;
    if (meta.kind !== (name === PYTHON_TOOL ? 'chat-python-deliveries' : NATIVE_DELIVERY) ||
        !Array.isArray(meta.fileIds) || !meta.fileIds.length) continue;
    const block = message.content.at(-1);
    const artifacts = name !== 'imagegen' && block?.type === 'text' ? receipt(block.text) : [];
    // Preserve declaration order within a batch. Image deliveries have no title until catalog lookup.
    for (const revisionId of meta.fileIds.toReversed()) {
      const file = artifacts.find(item => item.revision_id === revisionId);
      remember(file?.resource_id ?? revisionId, file?.title, revisionId);
    }
  }
  return [...latest.values()].reverse();
}
