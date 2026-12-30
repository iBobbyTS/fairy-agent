import { ConnectorError } from './graph.mjs';

const columns = {
  outlook: { mailRead: 'allow_mail_read', mailDraft: 'allow_outlook_draft', mailSend: 'allow_reply',
    calendarRead: 'allow_calendar_read', calendarWrite: 'allow_calendar_write' },
  gmail: { mailRead: 'allow_mail_read', mailDraft: 'allow_gmail_draft', mailSend: 'allow_reply' },
  'google-chat': { chatRead: 'allow_mail_read' },
};

export function consumer(value, changingPermissions) {
  if (value === undefined && !changingPermissions) return 'ambient';
  if (value !== 'chat' && value !== 'ambient') throw new ConnectorError(400, 'Invalid connector consumer');
  return value;
}

export function permissionsFor(row, client) {
  const chat = client === 'chat' ? JSON.parse(row.chat_permissions) : undefined;
  return Object.fromEntries(Object.entries(columns[row.provider]).map(([key, column]) =>
    [key, chat ? chat[key] === true : Boolean(row[column])]));
}

export function permissionsPatch(row, input) {
  const settings = ['label', 'pollIntervalMinutes', 'consumer', 'permissions'];
  if (row.provider === 'outlook') settings.push('calendarPollIntervalMinutes');
  if (Object.keys(input).some(key => !settings.includes(key))) throw new ConnectorError(400, 'Invalid connector account settings');
  const client = consumer(input.consumer, input.permissions !== undefined);
  const patch = input.permissions === undefined ? {} : input.permissions;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
      Object.entries(patch).some(([key, flag]) => !Object.hasOwn(columns[row.provider], key) || typeof flag !== 'boolean')) {
    throw new ConnectorError(400, 'Invalid connector permissions');
  }
  return { client, patch, flags: { ...permissionsFor(row, client), ...patch } };
}

export function setChatPermissions(db, id, flags) {
  db.prepare('UPDATE accounts SET chat_permissions = ? WHERE id = ?').run(JSON.stringify(flags), id);
}
