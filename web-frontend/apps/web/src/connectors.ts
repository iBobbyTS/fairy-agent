import {requestJson} from './ambient-api.ts';

export const connectorGroups = [
  {id: 'microsoft', name: 'Microsoft', services: ['outlook']},
  {id: 'google', name: 'Google', services: ['gmail', 'google-chat']},
] as const;
export type ConnectorGroup = typeof connectorGroups[number]['id'];

export const connectorProviders = [
  {id: 'outlook', name: 'Outlook'},
  {id: 'gmail', name: 'Gmail'},
  {id: 'google-chat', name: 'Google Chat'},
] as const;
export type ConnectorProvider = typeof connectorProviders[number]['id'];
export const permissionKeys = ['mailRead', 'mailDraft', 'mailSend', 'calendarRead', 'calendarWrite', 'chatRead'] as const;
export type SourceKind = 'mail' | 'calendar' | 'chat';
export function sourceKinds(provider: ConnectorProvider): SourceKind[] {
  return provider === 'outlook' ? ['mail', 'calendar'] : provider === 'gmail' ? ['mail'] : ['chat'];
}
export const connectorName = (id: ConnectorProvider) => connectorProviders.find(item => item.id === id)?.name ?? id;
export const connectorGroup = (provider: ConnectorProvider): ConnectorGroup => provider === 'outlook' ? 'microsoft' : 'google';

export function groupAccounts(accounts: Account[]) {
  const grouped = new Map<string, Account[]>();
  for (const account of accounts) {
    const key = account.identityKey ?? account.id;
    const group = grouped.get(key);
    if (group) group.push(account);
    else grouped.set(key, [account]);
  }
  return [...grouped.values()];
}
export type ConnectorConsumer = 'chat' | 'ambient';
export type Permission = typeof permissionKeys[number];

export interface Account {
  id: string;
  identityKey?: string;
  label: string;
  email: string;
  provider: ConnectorProvider;
  permissions: Partial<Record<Permission, boolean>>;
  chatPermissions: Partial<Record<Permission, boolean>>;
  calendarWriteGranted?: boolean;
  mailWriteGranted?: boolean;
  pollIntervalMinutes: number;
  calendarPollIntervalMinutes?: number;
  status: string;
  sources?: {kind: SourceKind; lastSyncAt?: string | null; status?: string; error?: string}[];
}

export type PollInterval = 'pollIntervalMinutes' | 'calendarPollIntervalMinutes';
export type AccountPatch = Partial<Pick<Account, 'label' | PollInterval>> & (
  | {consumer: ConnectorConsumer; permissions: Partial<Record<Permission, boolean>>}
  | {consumer?: never; permissions?: never}
);

export const servicePermissions: Record<ConnectorProvider, Permission[]> = {
  outlook: ['mailRead', 'mailDraft', 'mailSend', 'calendarRead', 'calendarWrite'],
  gmail: ['mailRead', 'mailDraft', 'mailSend'],
  'google-chat': ['chatRead'],
};

export function checkedAccount(account: Account) {
  if (!account || !Object.hasOwn(servicePermissions, account.provider) || 'allowAutoReply' in account ||
      !servicePermissions[account.provider].every(key => typeof account.permissions?.[key] === 'boolean'
        && typeof account.chatPermissions?.[key] === 'boolean')) throw Error('Invalid connector account');
  return account;
}

export async function authorizeConnector(provider: ConnectorProvider | ConnectorGroup, accountId?: string,
  options: {consumer?: ConnectorConsumer; calendarWrite?: boolean; mailWrite?: 'draft' | 'send'; anchorId?: string} = {}) {
  const response = await requestJson<{url: string}>('/api/connectors/' + provider + '/connect', 'POST', {accountId, ...options});
  const url = new URL(response.url);
  const allowed = (provider === 'outlook' || provider === 'microsoft') ? url.origin === 'https://login.microsoftonline.com' &&
    /^\/[\w.-]+\/oauth2\/v2\.0\/authorize$/.test(url.pathname)
    : url.origin === 'https://accounts.google.com' && url.pathname === '/o/oauth2/v2/auth';
  if (!allowed || url.username || url.password) {
    throw Error('Unexpected connector authorization URL');
  }
  location.assign(url);
}
