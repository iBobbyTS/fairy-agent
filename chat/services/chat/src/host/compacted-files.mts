import type { SessionEvent } from '../../../../packages/runtime/session.mjs';
import { isJsonSchemaRecord } from '../../../../packages/runtime/tools.mjs';
import { ARTIFACT_SAVED } from './artifact-edits.mjs';
import { fileIdPattern } from './files.mjs';
import { NATIVE_DELIVERY, NATIVE_TOOL } from './native-execution.mjs';
import { PYTHON_DELIVERY, PYTHON_TOOL } from './sandbox.mjs';

const validId = (id: unknown): id is string => typeof id === 'string' && fileIdPattern.test(id);

export function compactedFiles(events: readonly SessionEvent[]): { revisionId: string }[] {
  const calls = new Map<string, string>();
  const latest = new Map<string, { revisionId: string }>();
  function remember(id: unknown, revisionId: unknown) {
    if (!validId(id) || !validId(revisionId)) return;
    latest.delete(id);
    latest.set(id, { revisionId });
  }

  for (const { type, data } of events) {
    if (type === ARTIFACT_SAVED) remember(data.artifact.id, data.artifact.revisionId);
    if (type === 'turn/start' || type === 'turn/end') calls.clear();
    if (type === 'tool/call') calls.set(data.callId, data.name);
    if (type !== 'tool/result') continue;
    const { message, meta } = data;
    const name = calls.get(message.source.callId);
    calls.delete(message.source.callId);
    if (!name || message.isError || !meta || (message.name && message.name !== name)) continue;
    if (name === 'artifact_edit' && meta.kind === 'chat-artifact') {
      const doc = meta.artifact;
      if (isJsonSchemaRecord(doc) && doc.kind === 'document') remember(doc.id, doc.revisionId);
      continue;
    }
    if (name !== NATIVE_TOOL && name !== PYTHON_TOOL && name !== 'imagegen') continue;
    if (meta.kind !== (name === PYTHON_TOOL ? PYTHON_DELIVERY : NATIVE_DELIVERY) ||
        !Array.isArray(meta.fileIds) || !meta.fileIds.length) continue;
    // Images and older deliveries only have confirmed revision IDs. Never infer resource identity from stdout.
    const resources = name !== 'imagegen' && isJsonSchemaRecord(meta.resourceByRevision) ? meta.resourceByRevision : undefined;
    for (const revisionId of meta.fileIds.toReversed()) {
      if (typeof revisionId === 'string') remember(resources ? resources[revisionId] : revisionId, revisionId);
    }
  }
  return [...latest.values()].reverse();
}
