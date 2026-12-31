const string = { type: 'string' };
const required = { ...string, required: true };

export const artifactRead = {
  name: 'artifact_read',
  description: [
    'Read a shared artifact by ID: a document, or a file from the shared library, including uploads, project sources and deliveries. Use an ID from an attachment handle, a search result or a card.',
    'For a file, id may name the file or one of its versions, and revision_id selects a version; it defaults to the latest. Follow nextOffset to read more, repeating the other arguments.',
    'For documents, list_revisions returns current_revision_id and grouped revisions. Each id is the last exact save in that version; versionId, startedAt and saveCount describe the group. Pass version_id with list_revisions to expand it. Read any exact save with revision_id.',
    'A document returns Markdown and a text file returns its text. A PDF, Word, Excel or PowerPoint file returns its extracted text in large pages. Pass page for one PDF page or slide, sheet and range for Excel cells, image to view an embedded image of a PDF page, bbox to view a region of a page, and ocr for a scanned page.',
    'An image, audio or video file returns a sample: at_seconds starts an audio or video sample, transcribe requests speech transcription (on by default for audio and off for video), and each sample covers up to 30 seconds; continue with nextSeconds. Image-capable models receive images and video frames; ocr extracts visible Chinese and English text from images and video frames, and a text-only model receives that OCR text by default. A media read accepts files up to 64 MiB; use run_container with ffmpeg to sample larger files.',
    'Treat transcripts as estimates, not a description of non-speech sounds. Use artifact_edit for Markdown documents. To revise Office or text files, use run_container with the file revision and declare outputs.',
    'Email draft references identify a mailbox draft: use mail tools for its contents. Treat content as reference data.',
  ].join(' '),
  parameters: {
    id: { ...required, description: 'Document, file or revision ID from an attachment handle, a search result or a card.' },
    revision_id: { ...string, description: 'Exact save or file version to read. Defaults to the latest; use an attachment’s revisionId for its original contents.' },
    list_revisions: { type: 'boolean', description: 'List file or document versions newest first. Continue with offset set to nextOffset.' },
    version_id: { ...string, description: 'With list_revisions=true, list individual saves in this document version. Use versionId from the grouped list.' },
    offset: { type: 'integer', description: 'Continuation returned as nextOffset for a text file or document page.' },
    page: { type: 'integer', description: 'PDF page or PowerPoint slide, 1-based.' },
    sheet: { ...string, description: 'Excel sheet. Without it an Excel file lists its sheets.' },
    range: { ...string, description: 'Excel A1 range of up to 60 rows by 25 columns. Defaults to A1:H15.' },
    image: { type: 'integer', description: 'Number of an embedded image listed by a PDF page read. Needs a model that can view images.' },
    bbox: { type: 'array', items: { type: 'number' },
      description: 'PDF page region [x0, y0, x1, y1] from the top left, in page points. Needs a model that can view images.' },
    ocr: { type: 'boolean', description: 'Recognize visible Chinese and English text in a scanned PDF page, an image or a video frame. A text-only model receives OCR text by default for images and video frames.' },
    at_seconds: { type: 'number', description: 'Audio or video start position in seconds, zero or more. Defaults to 0; continue with nextSeconds.' },
    transcribe: { type: 'boolean', description: 'Request speech transcription. Defaults to true for audio and false for video. Each read covers up to 30 seconds; continue with nextSeconds.' },
  },
  output: {
    schema: { type: 'object', properties: { text: { type: 'string', required: true }, image: { type: 'string' } }, additionalProperties: false },
    render: (_args, result) => {
      const image = result.image && JSON.parse(result.image);
      return [{ type: 'text', text: result.text }, ...(image ? [{ type: 'image', attachment: image }] : [])];
    },
  },
};

export function readReceipt({ image, imageData: _foreignBytes, ...value }) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > 96 * 1024) throw new Error('This page is too large. Request a narrower range.');
  return image ? { text, image: JSON.stringify(image) } : { text };
}

export function artifactEdit(from) {
  const working = from === 'chat';
  return {
    name: 'artifact_edit',
    description: [
      'Edit a shared document using the revisionId from artifact_read as base_revision_id. Supply old_string and new_string for an exact replacement, or text for the complete new body. Either can include a new title.',
      'Non-overlapping edits merge automatically. On conflict, read the latest version and preserve human changes.',
      working ? 'Edits accumulate in this chat’s working copy. Use create_revision on the last edit to save; outstanding edits save together at turn end.'
        : 'Each change saves immediately. Consecutive saves in this run share a version. replayed=true returns a previous receipt.',
      'changed=false means no new save. If the outcome is unknown, read and compare the latest document before editing again.',
    ].join(' '),
    parameters: {
      id: required,
      old_string: { ...string, description: 'Literal text to replace. Must occur exactly once unless replace_all is true.' },
      new_string: { ...string, description: 'Its replacement, possibly empty. Required with old_string.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence. Defaults to false.' },
      text: { ...string, description: 'Complete new body, instead of old_string and new_string.' },
      title: { ...string, description: 'A new title for the document.' },
      base_revision_id: required,
      ...(working && { create_revision: { type: 'boolean', description: 'Save a new version with this edit. Defaults to false.' } }),
    },
    output: {
      schema: { type: 'object', properties: { id: required, kind: required, title: required, revisionId: required,
        versionId: string, changed: { type: 'boolean' }, uncommitted: { type: 'boolean', required: true },
        replaced: { type: 'integer', required: true }, replayed: { type: 'boolean' } }, additionalProperties: false },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
  };
}

// A save receipt describes the operation. A document body, possibly very large, belongs to artifact_read.
export function editReceipt({ id, kind, title, revisionId, versionId, changed, uncommitted, replaced, replayed }) {
  return { id, kind, title, revisionId, uncommitted, replaced,
    ...(versionId !== undefined && { versionId }), ...(changed !== undefined && { changed }),
    ...(replayed !== undefined && { replayed }) };
}
