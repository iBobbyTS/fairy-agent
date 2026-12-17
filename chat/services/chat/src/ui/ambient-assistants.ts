// Assistant names are optional context. Portal exposes the Ambient assistant list at /api/ambient/assistants;
// standalone Chat has no such route, so a failed lookup leaves the assistant ID as the label.
export function ambientAssistantsPath(base: string) {
  return base.replace(/\/+$/, '').replace(/\/chat$/, '') + '/ambient/assistants';
}

export function assistantNamesOf(value: unknown): Record<string, string> {
  const list = (value as { assistants?: unknown } | null | undefined)?.assistants;
  const names: Record<string, string> = {};
  if (!Array.isArray(list)) return names;
  for (const item of list) {
    const assistant = item as { id?: unknown; name?: unknown } | null;
    const name = typeof assistant?.name === 'string' ? assistant.name.trim() : '';
    if (typeof assistant?.id === 'string' && name) names[assistant.id] = name;
  }
  return names;
}
