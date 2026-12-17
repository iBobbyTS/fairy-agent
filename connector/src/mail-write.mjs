import { ConnectorError } from './graph.mjs';

// An event-triggered run may reply or forward, but only the message the Inbox event reported. The check lives here,
// beside the mail actions it guards, so Outlook and Gmail share one definition of the link.
export function eventTargetsMessage(db, accountId, eventId, resourceId) {
  return Boolean(db.prepare(`SELECT 1 FROM events
    WHERE id = ? AND account_id = ? AND event_type = 'mail.received' AND resource_id = ?`)
    .get(eventId, accountId, resourceId));
}

// The writes of an event-triggered run that restate the mail its event reported: a reply, a reply to all, or a
// forward, sent at once or saved as a draft. A new message and an existing draft keep the target they name.
export function restatesEventMessage(action, mode) {
  return action === 'reply_mail' || action === 'draft_reply' ||
    ['send_mail', 'create_mail_draft'].includes(action) && ['reply', 'reply_all', 'forward'].includes(mode);
}

export const mailWriteActions = new Set(['create_mail_draft', 'update_mail_draft', 'send_mail', 'send_mail_draft']);
const modes = ['new', 'reply', 'reply_all', 'forward'];
const recipientFields = ['to', 'cc', 'bcc'];
const email = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;

export function address(value) {
  return typeof value === 'string' && value.length <= 254 && email.test(value);
}

export function readMailFields(input) {
  const fields = {};
  for (const key of recipientFields) {
    if (input[key] === undefined) continue;
    if (!Array.isArray(input[key]) || input[key].length > 50 || input[key].some(value => !address(value))) {
      throw new ConnectorError(400, 'Provide up to 50 plain email addresses in ' + key);
    }
    fields[key] = [...new Map(input[key].map(value => [value.toLowerCase(), value])).values()];
  }
  if (input.subject !== undefined) {
    if (typeof input.subject !== 'string' || input.subject.length > 512 || /[\x00-\x1f\x7f]/.test(input.subject)) {
      throw new ConnectorError(400, 'Provide a single-line subject up to 512 characters');
    }
    fields.subject = input.subject;
  }
  return fields;
}

export function readMailWrite(action, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ConnectorError(400, 'Invalid mail fields');
  const update = action === 'update_mail_draft';
  if (action === 'send_mail_draft') return {};
  const mode = update ? undefined : input.mode;
  if (!update && !modes.includes(mode)) throw new ConnectorError(400, 'Choose new, reply, reply_all or forward');
  const fields = readMailFields(input);
  if (input.text !== undefined) {
    if (typeof input.text !== 'string' || input.text.length > 16_000) throw new ConnectorError(400, 'Provide mail text up to 16,000 characters');
    fields.text = input.text;
  }
  if (input.html !== undefined) {
    if (typeof input.html !== 'string' || input.html.length > 128_000 || input.text !== undefined) {
      throw new ConnectorError(400, 'Supply either text or HTML up to 128,000 characters');
    }
    fields.html = input.html;
  }
  if (update) {
    if (!Object.keys(fields).length) throw new ConnectorError(400, 'Provide at least one draft field to change');
    return fields;
  }
  if (mode === 'reply' || mode === 'reply_all') {
    if (fields.subject !== undefined || recipientFields.some(key => fields[key] !== undefined)) {
      throw new ConnectorError(400, 'Recipients and subject for a reply are derived from the original mail');
    }
    if (!fields.text?.trim() && !fields.html?.trim()) throw new ConnectorError(400, 'Provide reply content');
  } else if (!fields.to?.length) {
    throw new ConnectorError(400, 'Provide at least one To recipient');
  } else if (mode === 'forward' && fields.subject !== undefined) {
    throw new ConnectorError(400, 'The subject for a forward is derived from the original mail');
  }
  return { mode, ...fields };
}
