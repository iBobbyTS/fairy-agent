import type { TaskTarget } from '../host/scheduled-tasks.mjs';
import { chatText } from './locale-text.ts';

type Message = Readonly<Record<'en' | 'zh-CN', string>>;
type Text = (message: Message, values?: Readonly<Record<string, string | number>>) => string;

export type TaskTargetView = { text: string; threadId?: string; assistantId?: string; assistantName?: string;
  assistantHref?: string };

// The names of what a target stores as an ID. A name is absent until it was read, and null when it was read and
// not found or could not be read: the ID is shown then, so that two targets stay apart.
export type TaskPlaces = { collectionName?: string | null; chatTitle?: string | null };

function named(text: Text, name: string | null | undefined, id: string, kind: Message, withName: Message,
  byId: Message, value: string): string {
  if (name) return text(withName, { [value]: name });
  // An ID that is short already is shown whole.
  if (name === null) return text(byId, { id: id.length > 12 ? id.slice(0, 8) : id });
  return text(kind);
}

export function describeTaskTarget(target: TaskTarget, text: Text, assistantName?: string,
  places: TaskPlaces = {}): TaskTargetView {
  if (target.kind === 'thread') return { threadId: target.threadId, text: named(text, places.chatTitle, target.threadId,
    chatText.runsInExistingChat, chatText.runsInNamedChat, chatText.runsInChatById, 'title') };
  if (target.kind === 'ambient') return { text: text(chatText.runsInAmbientAssistant), assistantId: target.assistantId,
    assistantName: assistantName?.trim() || target.assistantId.slice(0, 8),
    assistantHref: '#ambient/' + encodeURIComponent(target.assistantId) };
  const project = target.organization === 'project';
  const filing = target.organization === 'none' ? text(chatText.notFiled)
    : named(text, places.collectionName, target.collectionId,
      project ? chatText.filedInProject : chatText.filedInGroup,
      project ? chatText.filedInProjectNamed : chatText.filedInGroupNamed,
      project ? chatText.filedInProjectById : chatText.filedInGroupById, 'name');
  return { text: text(chatText.runsInNewChatTitled, { title: target.title, filing }) };
}
