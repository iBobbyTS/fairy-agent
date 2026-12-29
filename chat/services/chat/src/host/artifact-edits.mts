import { fileIdPattern } from './files.mjs';
import { HttpError } from './http.mjs';
import { maxMarkdownBytes, type ArtifactDocument, type createArtifactStore } from './artifact-store.mjs';

// A literal replacement of the kind the native edit tool makes.
export interface ArtifactReplacement { oldString: string; newString: string; replaceAll: boolean }
// What one edit of the merged artifact_edit tool changes: a literal replacement, or the complete Markdown, and a title.
export interface ArtifactChange { oldString?: string; newString?: string; replaceAll?: boolean; markdown?: string; title?: string }
// The document as a task is rewriting it: the version the edits started from and the text with the edits applied.
export interface ArtifactWorking { baseRevisionId: string; title: string; markdown: string; replacements: ArtifactReplacement[]; rewritten?: boolean }
export interface ArtifactEdit {
  id: string; kind: 'document'; title: string; revisionId: string; uncommitted: boolean; replaced: number;
}
export interface UnsavedEdit { id: string; title: string; revisionId: string; reason: string }

// Session events for the versions saved when a turn ends: the cards of saved documents, and the changes not saved.
export const ARTIFACT_SAVED = 'fairy/artifact-saved';
export const ARTIFACT_UNSAVED = 'fairy/artifact-unsaved';

declare module '../../../../packages/runtime/session.mjs' {
  interface SessionEventMap {
    [ARTIFACT_SAVED]: { artifact: { id: string; title: string; revisionId: string } };
    [ARTIFACT_UNSAVED]: { title: string };
  }
}

type Applied = { markdown: string; replaced: number } | { error: 'missing' } | { error: 'ambiguous'; found: number };

// Replaces literal text like the native edit tool: the old text must occur exactly once unless replaceAll is set.
export function replaceText(markdown: string, replacement: ArtifactReplacement): Applied {
  const { oldString, newString, replaceAll } = replacement;
  if (!oldString) return { error: 'missing' };
  let count = 0;
  for (let at = markdown.indexOf(oldString); at >= 0; at = markdown.indexOf(oldString, at + oldString.length)) count++;
  if (!count) return { error: 'missing' };
  if (count > 1 && !replaceAll) return { error: 'ambiguous', found: count };
  const first = markdown.indexOf(oldString);
  return { replaced: count, markdown: replaceAll ? markdown.split(oldString).join(newString)
    : markdown.slice(0, first) + newString + markdown.slice(first + oldString.length) };
}

// Edits of one Chat service. A task edits a working copy of a document and saves a version only when it asks for one.
// Saving goes through the library, which indexes the new version, and not through the store alone.
export function createArtifactEdits(store: ReturnType<typeof createArtifactStore>,
  save: (id: string, input: { baseRevisionId: string; markdown: string }) => ArtifactDocument) {
  const working = new Map<string, Map<string, ArtifactWorking>>();

  function pending(sessionId: string, id: string): ArtifactWorking | undefined {
    return working.get(sessionId)?.get(id);
  }
  function forget(sessionId: string, id: string) {
    const documents = working.get(sessionId);
    documents?.delete(id);
    if (documents && !documents.size) working.delete(sessionId);
  }
  function start(sessionId: string, id: string): ArtifactWorking {
    const state = pending(sessionId, id);
    if (state) return state;
    const head = store.requireDocument(id);
    let documents = working.get(sessionId);
    if (!documents) working.set(sessionId, documents = new Map());
    const created = { baseRevisionId: head.revisionId, title: head.title, markdown: head.markdown, replacements: [] };
    documents.set(id, created);
    return created;
  }
  // Saves the working copy as one version. When the document changed elsewhere meanwhile, the same replacements go
  // onto its latest version; changes that no longer apply are dropped and reported.
  function commit(sessionId: string, id: string): ArtifactDocument {
    const state = pending(sessionId, id);
    const head = store.requireDocument(id);
    let markdown = state?.markdown ?? head.markdown;
    if (state && head.revisionId !== state.baseRevisionId) {
      // The replacements of a task go onto the latest version when the document changed elsewhere meanwhile.
      // A complete rewrite cannot be replayed that way, so it is dropped and reported like a replacement that no longer applies.
      if (state.rewritten) {
        forget(sessionId, id);
        throw new HttpError(409, '“' + head.title + '” changed while it was being rewritten, so the changes could not be saved. ' +
          'They were dropped: read it again and repeat the edit.');
      }
      markdown = head.markdown;
      for (const replacement of state.replacements) {
        const applied = replaceText(markdown, replacement);
        if ('error' in applied) {
          forget(sessionId, id);
          throw new HttpError(409, '“' + head.title + '” changed while it was being edited, so the changes could not be saved. ' +
            'They were dropped: read it again and repeat the edit.');
        }
        markdown = applied.markdown;
      }
    }
    const doc = save(id, { baseRevisionId: head.revisionId, markdown, ...(state ? { title: state.title } : {}) });
    forget(sessionId, id);
    return doc;
  }

  return {
    working: pending,
    // Applies one change to the working copy of a document, and saves a version when asked. The version the model
    // read before the edit, when it names one, must still be the current one.
    edit(sessionId: string, value: unknown, change: ArtifactChange, createRevision: boolean, baseRevisionId?: string): ArtifactEdit {
      const id = value;
      if (typeof id !== 'string' || !fileIdPattern.test(id)) throw new HttpError(400, 'Invalid artifact ID.');
      const head = store.requireDocument(id);
      if (baseRevisionId !== undefined && head.revisionId !== baseRevisionId) {
        throw new HttpError(409, '“' + head.title + '” changed since it was read. Read it again and repeat the edit.');
      }
      const state = start(sessionId, id);
      let replaced: number;
      if (change.markdown !== undefined) {
        if (change.oldString !== undefined || change.newString !== undefined) throw new HttpError(400, 'Pass the text to replace, or the complete Markdown.');
        if (Buffer.byteLength(change.markdown) > maxMarkdownBytes) throw new HttpError(413, 'Markdown documents can be up to 256 KiB.');
        // A complete rewrite counts as one replacement of the body.
        state.markdown = change.markdown;
        state.rewritten = true;
        replaced = 1;
      } else {
        const replacement: ArtifactReplacement = { oldString: change.oldString!, newString: change.newString!, replaceAll: change.replaceAll === true };
        if (typeof replacement.oldString !== 'string' || typeof replacement.newString !== 'string') {
          throw new Error('Supply the text to replace and its replacement.');
        }
        const applied = replaceText(state.markdown, replacement);
        if ('error' in applied) throw new Error(applied.error === 'missing'
          ? 'The text to replace was not found in “' + state.title + '”. Read the document with artifact_read and copy the passage exactly.'
          : 'The text to replace occurs ' + applied.found + ' times in “' + state.title +
            '”. Include more of the surrounding text to make it unique, or set replace_all.');
        if (Buffer.byteLength(applied.markdown) > maxMarkdownBytes) throw new HttpError(413, 'Markdown documents can be up to 256 KiB.');
        state.markdown = applied.markdown;
        state.replacements.push(replacement);
        replaced = applied.replaced;
      }
      if (change.title !== undefined) {
        if (typeof change.title !== 'string' || !change.title.trim()) throw new HttpError(400, 'Supply a document title.');
        state.title = change.title.trim();
      }
      if (!createRevision) {
        return { id, kind: 'document', title: state.title, revisionId: state.baseRevisionId, uncommitted: true, replaced };
      }
      const doc = commit(sessionId, id);
      return { id: doc.id, kind: 'document', title: doc.title, revisionId: doc.revisionId, uncommitted: false, replaced };
    },
    // Saves what a finished turn leaves open, as one version per document.
    settle(sessionId: string) {
      const saved: ArtifactDocument[] = [];
      const unsaved: UnsavedEdit[] = [];
      for (const id of [...working.get(sessionId)?.keys() ?? []]) {
        const state = pending(sessionId, id)!;
        // Edits that changed nothing leave the version as it is, and there is no new version to show.
        const before = store.requireDocument(id).revisionId;
        try {
          const doc = commit(sessionId, id);
          if (doc.revisionId !== before) saved.push(doc);
        } catch (error) {
          unsaved.push({ id, title: state.title, revisionId: state.baseRevisionId,
            reason: error instanceof Error ? error.message : 'The changes could not be saved.' });
          forget(sessionId, id);
        }
      }
      return { saved, unsaved };
    },
    discard(sessionId: string) { working.delete(sessionId); },
  };
}
