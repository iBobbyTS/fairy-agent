import {mergeText} from '@agent/contracts/document-merge';
import type {DocumentSave} from './artifact-api.ts';

// One clock for all the blocks in an editor. Further typing moves only the idle deadline.
export class SaveTimer {
  private idle?: ReturnType<typeof setTimeout>;
  private limit?: ReturnType<typeof setTimeout>;

  input(save: () => void) {
    const due = () => { this.cancel(); save(); };
    clearTimeout(this.idle);
    this.idle = setTimeout(due, 3_000);
    this.limit ??= setTimeout(due, 30_000);
  }

  cancel() {
    clearTimeout(this.idle);
    clearTimeout(this.limit);
    this.idle = this.limit = undefined;
  }
}

type Draft = {title: string; text: string};
type Snapshot = Draft & {end: boolean; request?: DocumentSave};
const same = (a: Draft, b: Draft) => a.title === b.title && a.text === b.text;

// Only one snapshot is sent at a time. A sent request stays immutable until its result is known,
// even for a new document whose ID was lost with the response. Unsent autosaves can coalesce,
// but an explicit save always keeps the draft as it was when the user pressed Save.
export class DocumentSaves {
  private queue: Snapshot[] = [];
  private session?: string;

  endVersion() {
    this.session = undefined;
  }

  enqueue(value: Draft, end: boolean) {
    const last = this.queue.at(-1);
    if (last && same(last, value)) {
      last.end ||= end;
      return;
    }
    if (last && !last.request && !last.end) this.queue.pop();
    this.queue.push({...value, end});
  }

  next(base?: Draft) {
    while (this.queue.length) {
      const item = this.queue[0];
      if (base && same(item, base)) {
        if (item.end) this.endVersion();
        this.queue.shift();
        continue;
      }
      const request = item.request ??= {editSessionId: this.session ??= crypto.randomUUID(),
        operationId: crypto.randomUUID(), saveKind: item.end ? 'explicit' : 'auto'};
      return {title: item.title, text: item.text, request};
    }
  }

  // Rebase both the live input and any queued boundary on the exact snapshot the server returned.
  accept(saved: Draft & {concurrentHuman?: true}, live: Draft) {
    const submitted = this.queue.shift()!;
    if (submitted.end) this.endVersion();
    const rebase = (draft: Draft) => {
      if (saved.concurrentHuman && saved.title !== submitted.title && draft.title !== submitted.title &&
          draft.title !== saved.title) return false;
      const text = mergeText(submitted.text, saved.text, draft.text, !saved.concurrentHuman);
      if (text === undefined) return false;
      draft.text = text;
      if (draft.title === submitted.title) draft.title = saved.title;
      return true;
    };
    if (!this.queue.every(rebase) || !rebase(live)) return;
    return live;
  }

  reject() {
    this.queue = [];
  }
}
