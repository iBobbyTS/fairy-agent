export function artifactEditRequest(event: Event) {
  const value = (event as CustomEvent).detail;
  if (!value || typeof value.instruction !== 'string' || !value.instruction.trim()) return;
  if (value.kind === 'document' && typeof value.id === 'string') {
    return `Edit this document artifact (ID ${JSON.stringify(value.id)}). Read its current version before editing.\n\n${value.instruction.trim()}`;
  }
  if (value.kind === 'email_draft' && typeof value.accountId === 'string' && typeof value.draftId === 'string') {
    return `Edit this email draft (source ID ${JSON.stringify(value.accountId + ':mail')}, draft ID ${JSON.stringify(value.draftId)}). Read the draft before editing. Keep it in the drafts folder.\n\n${value.instruction.trim()}`;
  }
}
