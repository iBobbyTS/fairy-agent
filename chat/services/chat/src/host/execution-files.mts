import { fileIdPattern, type ChatFile, type createFiles } from './files.mjs';
import { HttpError } from './http.mjs';
import type { createResourceLibrary } from './resource-library.mjs';
import type { Producer } from './resource-catalog.mjs';

export type Output = { name: string; title?: string; base_revision_id?: string };
export type PublishedFile = ChatFile & { version: number };
export const outputItems = {
  type: 'object', additionalProperties: false, properties: {
    name: { type: 'string', required: true, description: 'ASCII basename in the execution directory.' },
    title: { type: 'string', description: 'Display filename with extension. Defaults to the previous filename or name.' },
    base_revision_id: { type: 'string', description: 'Current file revision to update. Omit to create a separate file. A stale base is refused.' },
  },
} as const;

export const artifactItems = {
  type: 'object', additionalProperties: false, properties: {
    resource_id: { type: 'string', required: true }, revision_id: { type: 'string', required: true },
    title: { type: 'string', required: true }, version: { type: 'integer', required: true }, bytes: { type: 'integer', required: true },
  },
} as const;

export function reference(file: PublishedFile) {
  return { resource_id: file.resourceId!, revision_id: file.id, title: file.name, version: file.version, bytes: file.bytes };
}

export function outputDeclarations(items: (Output | string)[]) {
  const names = new Set<string>();
  const bases = new Set<string>();
  return items.map(item => {
    const output = typeof item === 'string' ? { name: item } : item;
    if (!output || typeof output.name !== 'string' || !output.name || names.has(output.name) ||
        Object.keys(output).some(key => !['name', 'title', 'base_revision_id'].includes(key))) {
      throw new HttpError(400, 'Declare each output filename once.');
    }
    const { title, base_revision_id: base } = output;
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 240 || /[\x00-\x1f/\\]/.test(title) || title === '.' || title === '..')) {
      throw new HttpError(400, 'Use a valid output title.');
    }
    if (base !== undefined && (typeof base !== 'string' || !fileIdPattern.test(base) || bases.has(base))) {
      throw new HttpError(400, 'Choose a distinct current revision for each output.');
    }
    names.add(output.name);
    if (base) bases.add(base);
    return output;
  });
}

// Staging may take minutes. Check the base after staging, synchronously with the catalog write.
export function executionPublisher(files: ReturnType<typeof createFiles>, library: ReturnType<typeof createResourceLibrary>) {
  function title(output: Output) {
    const base = output.base_revision_id;
    if (base) library.replaceable(base);
    return output.title ?? (base ? files.info(base).name : output.name);
  }
  return {
    title,
    publish(ref: Parameters<typeof files.saveOutput>[0], output: Output, actor: 'chat' | 'ambient', producer: Producer, id?: string) {
      const file = files.saveOutput({ ...ref, name: title(output) }, id, output.base_revision_id, actor, producer);
      return { ...file, version: library.revisions(file.resourceId!).files.length };
    },
  };
}
