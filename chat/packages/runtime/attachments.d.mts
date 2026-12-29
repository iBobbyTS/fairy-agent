export interface FileAttachmentRef {
  attachmentId: string;
  name: string;
  bytes: number;
}
export interface ImageAttachmentRef extends FileAttachmentRef {
  mediaType: 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/png';
  width: number;
  height: number;
}
export interface SaveImageAttachment {
  mediaType: ImageAttachmentRef['mediaType'];
  data: Uint8Array;
  name?: string;
  signal?: AbortSignal;
}
export class LocalAttachmentStore {
  constructor(options?: { home?: string });
  readonly imageLimits: { readonly maxImagesPerMessage: number; readonly maxMessageImageBytes: number; readonly maxImageBytes: number };
  isAttachmentError(error: unknown): boolean;
  fileHostPath(ref: FileAttachmentRef): string | undefined;
  saveFile(options: { name: string; data: Uint8Array; signal?: AbortSignal }): Promise<FileAttachmentRef>;
  saveFileStream(options: { name: string; data: AsyncIterable<Uint8Array> | Iterable<Uint8Array>; signal?: AbortSignal }): Promise<FileAttachmentRef>;
  readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncGenerator<Buffer>;
  saveImage(options: SaveImageAttachment): Promise<ImageAttachmentRef>;
  readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<{ ref: ImageAttachmentRef; data: Buffer }>;
}
export type AttachmentStore = LocalAttachmentStore;
