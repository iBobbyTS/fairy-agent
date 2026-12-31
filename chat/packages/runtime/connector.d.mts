type Client = 'chat' | 'ambient';
type Fields = Record<string, { type: string }>;
export const connectorSources: { name: 'connector_sources'; description: string; parameters: {} };
export interface ConnectorAction<C extends Client> {
  name: string;
  kind: 'mail' | 'calendar' | 'chat';
  access: 'read' | 'draftRead' | 'draft' | 'send' | 'calendarWrite';
  description: string;
  parameters: Fields & { source_id: C extends 'chat' ? { type: 'string'; required: true } : { type: 'string' } };
  request(args: Record<string, unknown>): {
    action: string;
    sourceId: C extends 'chat' ? string : string | undefined;
    resourceId?: string;
    input: Record<string, unknown>;
  };
}
export function connectorActions<C extends Client>(client: C): ConnectorAction<C>[];
