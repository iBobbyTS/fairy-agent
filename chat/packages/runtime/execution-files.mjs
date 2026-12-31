export const outputItems = {
  type: 'object', additionalProperties: false, properties: {
    name: { type: 'string', required: true, description: 'ASCII basename in the execution directory.' },
    title: { type: 'string', description: 'Display filename with extension. Defaults to the previous filename or name.' },
    base_revision_id: { type: 'string', description: 'Current file revision to update. Omit to create a separate file. A stale base is refused.' },
    allow_empty: { type: 'boolean', description: 'Only for user-requested lists that may be empty. Name and title must both use .txt, .log or .jsonl.' },
    min_pages: { type: 'integer', description: 'Minimum rendered pages (DOCX, XLSX or PDF). For an exact count set both page limits.' },
    max_pages: { type: 'integer', description: 'Maximum rendered pages (DOCX, XLSX or PDF). Set when the user requests a page limit.' },
  },
};

export const artifactItems = {
  type: 'object', additionalProperties: false, properties: {
    resource_id: { type: 'string', required: true }, revision_id: { type: 'string', required: true },
    title: { type: 'string', required: true }, version: { type: 'integer', required: true }, bytes: { type: 'integer', required: true },
  },
};

export const executionFiles = {
  inputs: { type: 'array', description: 'Library revisions to read under unique ASCII basenames.', items: {
    type: 'object', additionalProperties: false, properties: {
      revision_id: { type: 'string', required: true }, alias: { type: 'string', required: true },
    },
  } },
  outputs: { type: 'array', description: 'Only these declared files are published, after the entire batch passes validation.', items: outputItems },
};

export const pythonParameters = {
  code: { type: 'string', required: true, description: 'Python source to execute, up to 32 KiB.' },
  ...executionFiles,
};

export const containerParameters = {
  command: { type: 'string', required: true, description: 'Nonempty shell command up to 64 KiB.' },
  ...executionFiles,
  timeout_seconds: { type: 'integer', description: 'Command time limit, 1–600 seconds. Defaults to 120.' },
  recreate: { type: 'boolean', description: 'Set true only after receiving a destroyed-workspace notice.' },
};

export const outputGuidance = 'Declared DOCX/XLSX/PDF outputs are rendered before publication. For exact pagination set outputs[].min_pages = max_pages; use the returned pageCount. On rejection fix the issue and retain the limits. A missing or invalid file rejects the entire batch.';

const fileIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function validateOutputs(items, reject) {
  if (!Array.isArray(items) || items.length > 6) throw reject('Select up to six output files.');
  const names = new Set();
  const bases = new Set();
  return items.map(output => {
    if (!output || typeof output.name !== 'string' || !output.name || names.has(output.name) ||
        Object.keys(output).some(key => !Object.hasOwn(outputItems.properties, key))) {
      throw reject('Declare each output filename once.');
    }
    if (output.allow_empty !== undefined && typeof output.allow_empty !== 'boolean') throw reject('Use a boolean for allow_empty.');
    const { min_pages: min, max_pages: max } = output;
    if ([min, max].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1 || n > 1000)) ||
        (min !== undefined && max !== undefined && min > max)) {
      throw reject('Choose ordered page limits between 1 and 1000.');
    }
    const { title, base_revision_id: base } = output;
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || !title.isWellFormed() || title.length > 240 || /[\x00-\x1f/\\]/.test(title) || title === '.' || title === '..')) {
      throw reject('Use a valid output title.');
    }
    if (base !== undefined && (typeof base !== 'string' || !fileIdPattern.test(base) || bases.has(base))) {
      throw reject('Choose a distinct current revision for each output.');
    }
    names.add(output.name);
    if (base) bases.add(base);
    return output;
  });
}

export function renderDelivery(_args, result) {
  return [{ type: 'text', text: result.artifacts.length ? result.text + '\n' + JSON.stringify({ artifacts: result.artifacts }) : result.text }];
}

// collectOutputs has already verified names, uniqueness and digests. Neither product may publish a subset.
export function nativeBatch(declarations, deliveries) {
  if (deliveries.length !== declarations.length) throw new Error('Missing declared output. No files published.');
  return deliveries.map(delivery => ({ ...delivery, declaration: declarations.find(item => item.name === delivery.name) }));
}

export function reference(file) {
  return { resource_id: file.resourceId, revision_id: file.revisionId ?? file.id, title: file.name, version: file.version, bytes: file.bytes };
}

export function nativeReceipt(output, checks, saved) {
  const artifacts = saved.map(reference);
  const receipts = artifacts.map(file => `Delivered ${file.title} (revision ${file.revision_id}).`);
  const text = [output, ...checks, ...receipts].filter(Boolean).join('\n') || 'Command completed without output.';
  return { text, fileIds: artifacts.map(item => item.revision_id), artifacts };
}
