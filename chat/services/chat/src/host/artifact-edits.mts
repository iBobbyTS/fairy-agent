import { fileIdPattern } from './files.mjs';
import { HttpError } from './http.mjs';
import { markdownOf, mergeDocument, titleOf, type ArtifactDocument, type DocumentSave, type createArtifactStore } from './artifact-store.mjs';

// A literal replacement of the kind the native edit tool makes.
export interface ArtifactReplacement { oldString: string; newString: string; replaceAll: boolean }
export interface ArtifactChange { old_string?: unknown; new_string?: unknown; replace_all?: unknown; text?: unknown; title?: unknown }
export type ArtifactWorking = { baseRevisionId: string; title: string; markdown: string };
export interface ArtifactEdit {
  id: string; kind: 'document'; title: string; revisionId: string; uncommitted: boolean; replaced: number;
  versionId?: string; changed?: boolean;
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

// Apply to an immutable snapshot. Only a successful operation may replace the working copy.
export function applyEdit(source: Pick<ArtifactDocument, 'title' | 'markdown'>, change: ArtifactChange) {
  const title = change.title === undefined ? source.title : titleOf(change.title);
  const { old_string: oldString, new_string: newString, replace_all: replaceAll, text } = change;
  if (text !== undefined) {
    if (oldString !== undefined || newString !== undefined || replaceAll !== undefined) {
      throw new HttpError(400, 'Pass old_string with new_string, or the complete text.');
    }
    return { title, markdown: markdownOf(text), replaced: 1 };
  }
  if (typeof oldString !== 'string' || typeof newString !== 'string' || (replaceAll !== undefined && typeof replaceAll !== 'boolean')) {
    throw new HttpError(400, 'Supply the text to replace and its replacement.');
  }
  const applied = replaceText(source.markdown, { oldString, newString, replaceAll: replaceAll === true });
  if ('error' in applied) throw new HttpError(409, applied.error === 'missing'
    ? 'The text to replace was not found in “' + source.title + '”. Read the document with artifact_read and copy the passage exactly.'
    : 'The text to replace occurs ' + applied.found + ' times in “' + source.title +
      '”. Include more of the surrounding text to make it unique, or set replace_all.');
  return { title, markdown: markdownOf(applied.markdown), replaced: applied.replaced };
}

export function createArtifactEdits(store: ReturnType<typeof createArtifactStore>,
  save: (id: string, input: ArtifactWorking & { saveKind: 'auto' | 'explicit' }, sessionId: string) => DocumentSave) {
  const working = new Map<string, Map<string, ArtifactWorking>>();
  function pending(sessionId: string, id: string) {
    return working.get(sessionId)?.get(id);
  }
  return {
    working: pending,
    edit(sessionId: string, id: string, change: ArtifactChange, createRevision: boolean, baseRevisionId: string): ArtifactEdit {
      if (!fileIdPattern.test(id)) throw new HttpError(400, 'Invalid artifact ID.');
      const state = pending(sessionId, id);
      if (state && baseRevisionId !== state.baseRevisionId) {
        throw new HttpError(409, 'The working copy has a different base. Read it again before editing.');
      }
      const source = state ?? store.requireDocument(id, baseRevisionId);
      const { title, markdown, replaced } = applyEdit(source, change);
      const next = { baseRevisionId, title, markdown };
      const documents = working.get(sessionId);
      const forget = () => {
        documents?.delete(id);
        if (documents && !documents.size) working.delete(sessionId);
      };
      if (!createRevision) {
        // Validate now, but do not advance the base to a version the model never read. A second
        // full-text edit based on the same read must still preserve concurrent human edits.
        if (!store.isCurrentDocument(id, baseRevisionId)) {
          const base = store.requireDocument(id, baseRevisionId);
          const head = store.requireDocument(id);
          try { mergeDocument(base, head, next); }
          catch (error) {
            if (error instanceof HttpError && error.status === 409) forget();
            throw error;
          }
        }
        if (documents) documents.set(id, next);
        else working.set(sessionId, new Map([[id, next]]));
        return { id, kind: 'document', title, revisionId: baseRevisionId, uncommitted: true, replaced };
      }
      // A rejected commit must not be retried by turn settlement.
      forget();
      const doc = save(id, { ...next, saveKind: 'explicit' }, sessionId);
      return { id, kind: 'document', title: doc.title, revisionId: doc.revisionId, uncommitted: false, replaced,
        versionId: doc.versionId, changed: doc.changed };
    },
    settle(sessionId: string) {
      const saved: ArtifactDocument[] = [];
      const unsaved: UnsavedEdit[] = [];
      const documents = working.get(sessionId);
      working.delete(sessionId);
      for (const [id, state] of documents ?? []) {
        try {
          const doc = save(id, { ...state, saveKind: 'auto' }, sessionId);
          if (doc.changed) saved.push(doc);
        } catch (error) {
          unsaved.push({ id, title: state.title, revisionId: state.baseRevisionId,
            reason: error instanceof Error ? error.message : 'The changes could not be saved.' });
        }
      }
      return { saved, unsaved };
    },
    discard(sessionId: string) { working.delete(sessionId); },
  };
}
