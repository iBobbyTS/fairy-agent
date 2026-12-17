import type { Branch, MessageRow } from './api';

export interface MessagePosition {
  boundary: number;
  role: MessageRow['role'];
}

export interface VersionAnchor extends MessagePosition {
  offset: number;
  direction: 'previous' | 'next';
}

export interface MessageVersions {
  index: number;
  total: number;
  previous?: string;
  next?: string;
}

// A fork copies the prefix up to its cut. At the cut, an edit replaces the
// question and answer, while a retry replaces only the answer. Later turns
// belong to the new path even when their event offsets happen to coincide.
export function versionsAt(
  branches: readonly Branch[],
  active: string,
  preferred: readonly string[],
  boundary: number,
) {
  if (branches.length < 2) return () => undefined;
  const paths = new Map<string, { prefix: string; user: string; assistant: string }>();
  for (const branch of branches) {
    const mode = branch.mode ?? (branch.title === 'Edited branch' ? 'edit'
      : branch.title === 'Regenerated branch' ? 'regenerate' : undefined);
    const parent = branch.parentId && mode ? paths.get(branch.parentId) : undefined;
    const cut = branch.throughVersion;
    const id = branch.id;
    if (parent && cut !== undefined && cut > boundary) {
      paths.set(id, parent);
    } else if (parent && cut === boundary) {
      paths.set(id, { prefix: parent.prefix, user: mode === 'edit' ? id : parent.user, assistant: id });
    } else {
      paths.set(id, { prefix: id, user: id, assistant: id });
    }
  }
  const current = paths.get(active);
  return (role: MessageRow['role']): MessageVersions | undefined => {
    if (!current) return;
    const matches = (path: typeof current) => path.prefix === current.prefix &&
      (role === 'user' || path.user === current.user);
    const siblings = [...new Set([...paths.values()].filter(matches).map(path => path[role]))];
    if (siblings.length < 2) return;
    const index = siblings.indexOf(current[role]);
    function destination(version: string | undefined) {
      if (!version) return;
      return preferred.find(id => {
        const path = paths.get(id);
        return path && matches(path) && path[role] === version;
      }) ?? version;
    }
    return { index: index + 1, total: siblings.length, previous: destination(siblings[index - 1]),
      next: destination(siblings[index + 1]) };
  };
}
