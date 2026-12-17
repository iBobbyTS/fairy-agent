const savers = new Map<string, () => Promise<void>>();

export type Values = Record<string, unknown>;

// What follows from reading the saved state of an interactive answer. The copy of this browser is moved to the
// server only when the server has none, and nothing at all is written while the saved state could not be read:
// that is not the same as no saved state, and an older copy must not replace what another device saved.
export type Reconcile =
  | { kind: 'show'; values: Values | undefined }
  | { kind: 'create'; values: Values }
  | { kind: 'conflict'; saved: Values }
  | { kind: 'unread' };

export function reconcileRead(read: 'unread' | Values | null, held?: Values, local?: Values): Reconcile {
  if (read === 'unread') return { kind: 'unread' };
  if (read !== null) {
    // Something is stored. A change that was made without knowing it is the user's to keep or to drop.
    return held && JSON.stringify(held) !== JSON.stringify(read) ? { kind: 'conflict', saved: read } : { kind: 'show', values: read };
  }
  const copy = held ?? local;
  return copy ? { kind: 'create', values: copy } : { kind: 'show', values: undefined };
}

export function registerWidget(path: string, save: () => Promise<void>) {
  savers.set(path, save);
  return () => {
    if (savers.get(path) === save) savers.delete(path);
  };
}

export async function saveBranchWidgets(branch: string) {
  await Promise.all([...savers].filter(([path]) => path.startsWith(branch + '/widgets/')).map(([, save]) => save()));
}
