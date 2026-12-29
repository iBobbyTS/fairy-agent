import {diffLines} from 'diff';
import {
  ArtifactError, createDocument, listFileVersions, loadArtifact, loadDocument, readFileBytes, restoreDocument,
  listRevisions, saveDocument, saveFileVersion, type ArtifactDocument, type ArtifactFileRecord, type ArtifactMaker,
  type ArtifactRevision, type DocumentSave,
} from './artifact-api.ts';
import {decodeText, encodeText, lineEnds, readsAsText, type TextEncoding} from './text-files.ts';

// What the editor holds: a document of the library, or a plain text file of it. A document is named by its ID and has
// a version that is current. A file is named by the version of it that is current, and stays the same file through
// its resource: every save writes a version of it, as every save of a document does.
export type ArtifactText = {
  // The document, or the resource of the file: what its versions are versions of.
  id: string;
  // Only the immutable revision is a read address or a base for saving.
  revisionId: string;
  versionId?: string;
  changed?: boolean;
  concurrentHuman?: true;
  replayed?: true;
  title: string;
  text: string;
  updatedAt?: string | number;
  // When a version was saved from this page, where the service keeps no time of its own.
  savedAt?: number;
  // How much a file holds, as a new version holds something else.
  bytes?: number;
  // The one project that holds the file as a source, where a new version of it replaces the source.
  project?: string;
  // How a text file is written back: its encoding, byte order mark and line ends. A document keeps those of the page.
  encoding?: TextEncoding;
  bom?: boolean;
  ends?: '\r\n' | '\n';
  // Who made the version that is current, where the service states it.
  maker?: ArtifactMaker;
};
// One version of a document or of a file: what it holds, when it was made, and who made it. The history is one
// timeline for the user, Chat and Ambient together, so the maker is part of what a version is.
export type ArtifactVersion = {
  revisionId: string; title: string; at?: string | number; ordinal?: number; maker?: ArtifactMaker;
  versionId?: string; startedAt?: string | number; saveCount?: number; restoredFrom?: string | null;
};
// Where something is read: the document or resource, and the file a link named.
export type ArtifactWhere = {id: string; file?: ArtifactFileRecord};

// A document as the editor holds it.
const held = ({markdown, ...rest}: ArtifactDocument): ArtifactText => ({...rest, text: markdown});
const version = ({createdAt, createdBy, ...rest}: ArtifactRevision): ArtifactVersion =>
  ({...rest, at: createdAt, ...(createdBy && {maker: createdBy})});

export const documentText = {
  kind: 'document' as const,
  async load(where: ArtifactWhere, revisionId?: string): Promise<ArtifactText> {
    return held(await loadDocument(where.id, revisionId));
  },
  create: async (title: string, text: string, save: DocumentSave) => held(await createDocument(title, text, save)),
  save: async (record: ArtifactText, title: string, text: string, save: DocumentSave) =>
    held(await saveDocument(record.id, record.revisionId, title, text, save)),
  versions: async (where: ArtifactWhere, versionId?: string) => (await listRevisions(where.id, versionId)).items.map(version),
  restore: async (record: ArtifactText, revisionId: string, operationId: string) =>
    held(await restoreDocument(record.id, record.revisionId, revisionId, operationId)),
};

// A comparison reads two immutable saves, even if the open editor or the group head has moved on.
export async function compareSaves(where: ArtifactWhere, before: ArtifactVersion, after: ArtifactVersion) {
  const [left, right] = await Promise.all([before, after].map(item => documentText.load(where, item.revisionId)));
  // Bound diff work for large rewrites. In that case show both full bodies instead.
  const changes = left.text === right.text ? [] : diffLines(left.text, right.text, {maxEditLength: 2048}) ?? [
    {removed: true, added: false, value: left.text}, {removed: false, added: true, value: right.text},
  ];
  return {before, after, changes};
}

async function read(file: ArtifactFileRecord): Promise<ArtifactText> {
  const {bytes, truncated} = await readFileBytes(file);
  // A part of a file or bytes that are not text must never be written back as the whole file.
  if (truncated) throw new ArtifactError(422);
  const decoded = decodeText(bytes);
  if (!decoded || !readsAsText(bytes)) throw new ArtifactError(422);
  // The byte order mark and the line ends are kept out of the text, which the editors of the page read as lines of
  // their own, and written back when the file is saved. A UTF-16 file keeps its encoding.
  const bom = decoded.text.startsWith('\ufeff');
  const raw = bom ? decoded.text.slice(1) : decoded.text;
  const ends = lineEnds(raw);
  const text = raw.replace(/\r\n/g, '\n');
  return {id: file.resourceId ?? file.id, revisionId: file.revisionId ?? file.id, title: file.title, text, bytes: file.bytes,
    encoding: decoded.encoding, bom, ends,
    project: file.projectIds?.length === 1 ? file.projectIds[0] : undefined};
}

// The bytes of a text file as it was read: its encoding and byte order mark, and its line ends put back where the
// editors of the page keep line breaks of their own.
export function fileBytes(record: Pick<ArtifactText, 'encoding' | 'bom' | 'ends'> | undefined, text: string): Uint8Array<ArrayBuffer> {
  const content = record?.ends === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
  return encodeText(content, record?.encoding, Boolean(record?.bom));
}

export const fileText = {
  kind: 'file' as const,
  // The version that is current. A version that a later one replaced opens as that later one, as a link to the file
  // keeps opening the file.
  async load(where: ArtifactWhere, versionId?: string): Promise<ArtifactText> {
    let file: ArtifactFileRecord;
    if (versionId) file = await revision(versionId);
    else {
      // The file a link named is where its versions are read from.
      const opened = where.file ?? await revision(where.id);
      if (!opened.resourceId) return read(opened);
      const {files} = await listFileVersions(opened.resourceId);
      const head = files[0];
      const current = head?.revisionId ?? head?.id;
      file = current && current !== (opened.revisionId ?? opened.id) ? await revision(current) : opened;
    }
    return read(file);
  },
  async save(record: ArtifactText, title: string, text: string): Promise<ArtifactText> {
    const saved = await saveFileVersion(title, record.revisionId, fileBytes(record, text), record.project);
    return {id: record.id, revisionId: saved.revisionId ?? saved.id, title: saved.name || title, text, bytes: saved.bytes,
      encoding: record.encoding, bom: record.bom, ends: record.ends,
      project: record.project, savedAt: Date.now()};
  },
  // The versions of a file are listed newest first. The service records who made each one and when; a version it
  // recorded before it kept those is still listed, counted from the first, with its name for a title.
  versions: async (where: ArtifactWhere) => {
    const {files} = await listFileVersions(where.id);
    return files.map((file, at) => ({revisionId: file.revisionId ?? file.id, title: file.title || file.name || '',
      ordinal: files.length - at, ...(file.versionAt && {at: file.versionAt}), ...(file.createdBy && {maker: file.createdBy})}));
  },
  // A version is restored as a new version that carries what it holds.
  restore: async (record: ArtifactText, revisionId: string) => {
    const value = await read(await revision(revisionId));
    return fileText.save({...record, encoding: value.encoding, bom: value.bom, ends: value.ends}, record.title, value.text);
  },
};

async function revision(id: string): Promise<ArtifactFileRecord> {
  const record = await loadArtifact(id);
  if (record.kind !== 'file') throw new ArtifactError(404);
  return record;
}
